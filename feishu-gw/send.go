// send.go: the Feishu operations the bridge actually uses, and nothing else.
//
// The bridge used to reach for the SDK for each of them; what it needs from Feishu is create,
// reply, patch, "who sent this", "give me that attachment" and the two reaction marks. Keeping
// the list closed is the point — anything else it might want later is a new decision, not a
// fallthrough.
package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"sync"

	lark "github.com/larksuite/oapi-sdk-go/v3"
	larkcore "github.com/larksuite/oapi-sdk-go/v3/core"
	larkim "github.com/larksuite/oapi-sdk-go/v3/service/im/v1"
)

// feishuError carries Feishu's own code so the bridge can log what Feishu said instead of "400".
type feishuError struct {
	code int
	msg  string
}

func (e *feishuError) Error() string { return fmt.Sprintf("feishu %d: %s", e.code, e.msg) }

// maxFutileRebuilds: a rebuilt client is this process's only repair for a dead tenant token, and on
// 2026-12-14 it proved to be no repair at all — four rebuilds over three seconds each sent the same
// token Feishu had already dropped, and only a restart cleared it. Once a run of rebuilds is this
// long the token lives somewhere a new client does not reach, so the repair becomes exiting: launchd
// starts a process with an empty cache (ThrottleInterval is 10s, so a restart is cheap).
const maxFutileRebuilds = 3

type sender struct {
	clients *clientSet
	out     *logging
	// exit is os.Exit in production; tests replace it to watch the decision without dying.
	exit func(int)

	mu     sync.Mutex
	futile int
}

// clientSet owns the SDK client so a dead tenant token can be replaced at the first rejection.
//
// The SDK keeps the tenant token in memory until its own expiry and never re-fetches it when Feishu
// answers "invalid token". One failed refresh — a proxy blip is enough — leaves the process sending
// a token Feishu has already dropped, and every call fails until someone restarts it. A rebuilt
// client is meant to start with an empty cache; when it does not, sender counts the failures and
// exits instead (see maxFutileRebuilds).
type clientSet struct {
	mu    sync.Mutex
	build func() *lark.Client
	live  *lark.Client
}

func newClientSet(build func() *lark.Client) *clientSet {
	set := &clientSet{build: build}
	if build != nil {
		set.live = build()
	}
	return set
}

func (c *clientSet) get() *lark.Client {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.live
}

// reset replaces the client only if it is still the one that failed: a burst of calls that all hit
// the stale token must rebuild once, not once per call.
func (c *clientSet) reset(stale *lark.Client) {
	if c.build == nil {
		return
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.live != stale {
		return
	}
	c.live = c.build()
}

// staleTokenCodes: 99991663 "invalid access token", 99991668 "tenant token invalid or expired".
// Both mean the token is unusable and the SDK cannot recover from it on its own.
var staleTokenCodes = map[int]bool{99991663: true, 99991668: true}

func isStaleToken(err error) bool {
	var feishu *feishuError
	if !errors.As(err, &feishu) {
		return false
	}
	return staleTokenCodes[feishu.code]
}

// guard runs one operation and retries it once after replacing the client when Feishu says the token
// is dead. Only that error is retried: a timeout means the call may already have landed, so retrying
// it could post twice.
func (s *sender) guard(what string, op func(*lark.Client) error) error {
	client := s.clients.get()
	err := op(client)
	if err == nil {
		s.healed()
		return nil
	}
	if !isStaleToken(err) {
		// Anything other than a token rejection says nothing about the token, so it neither proves
		// nor disproves the rebuild; leave the run alone.
		return err
	}
	s.out.emit("stale token", map[string]any{"what": what, "err": err.Error()})
	s.clients.reset(client)
	retried := op(s.clients.get())
	if retried == nil {
		s.healed()
		return nil
	}
	if isStaleToken(retried) {
		s.rebuildFailed(what, retried)
	}
	return retried
}

// healed clears the futile run: a call Feishu accepted is proof that the token in hand works.
func (s *sender) healed() {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.futile = 0
}

// rebuildFailed records a stale token that survived a client rebuild and exits once the run shows
// the rebuild cannot heal this process. The failing call still returns its error: the caller has a
// request to answer, and the exit lands between operations, not inside one.
func (s *sender) rebuildFailed(what string, err error) {
	s.mu.Lock()
	s.futile++
	futile := s.futile
	s.mu.Unlock()
	s.out.emit("stale token survived a rebuild", map[string]any{"what": what, "futile": futile, "err": err.Error()})
	if futile < maxFutileRebuilds {
		return
	}
	s.out.emit("token cache will not heal, exiting for a fresh process", map[string]any{"futile": futile})
	exit := s.exit
	if exit == nil {
		exit = os.Exit
	}
	exit(1)
}

// create posts one message. receiveIDType is "chat_id" (everybody in that chat) or "open_id"
// (that person's DM, which is reachable before the bot has ever seen a message from them).
func (s *sender) create(ctx context.Context, receiveIDType, receiveID, msgType, content, uuid string) (string, error) {
	kind := larkim.CreateMessageV1ReceiveIDTypeChatId
	if receiveIDType == "open_id" {
		kind = larkim.CreateMessageV1ReceiveIDTypeOpenId
	}
	var messageID string
	err := s.guard("create", func(client *lark.Client) error {
		body := larkim.NewCreateMessageReqBodyBuilder().
			ReceiveId(receiveID).
			MsgType(msgType).
			Content(content)
		if uuid != "" {
			body = body.Uuid(uuid)
		}
		response, err := client.Im.Message.Create(ctx, larkim.NewCreateMessageReqBuilder().
			ReceiveIdType(kind).
			Body(body.Build()).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		if response.Data == nil || response.Data.MessageId == nil {
			return fmt.Errorf("feishu returned no message id")
		}
		messageID = *response.Data.MessageId
		return nil
	})
	return messageID, err
}

func (s *sender) reply(ctx context.Context, messageID, msgType, content string, inThread bool, uuid string) (string, error) {
	body := larkim.NewReplyMessageReqBodyBuilder().
		MsgType(msgType).
		Content(content)
	if inThread {
		body = body.ReplyInThread(true)
	}
	if uuid != "" {
		body = body.Uuid(uuid)
	}
	var replied string
	err := s.guard("reply", func(client *lark.Client) error {
		response, err := client.Im.Message.Reply(ctx, larkim.NewReplyMessageReqBuilder().
			MessageId(messageID).
			Body(body.Build()).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		if response.Data == nil || response.Data.MessageId == nil {
			return fmt.Errorf("feishu returned no message id")
		}
		replied = *response.Data.MessageId
		return nil
	})
	return replied, err
}

func (s *sender) patch(ctx context.Context, messageID, content string) error {
	return s.guard("patch", func(client *lark.Client) error {
		response, err := client.Im.Message.Patch(ctx, larkim.NewPatchMessageReqBuilder().
			MessageId(messageID).
			Body(larkim.NewPatchMessageReqBodyBuilder().Content(content).Build()).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		return nil
	})
}

// reactionAdd puts one of the app's own emoji on a message and answers its reaction id, the handle
// the removal needs. Feishu has no "replace one reaction with another", so a turn that settles is a
// delete followed by a create.
func (s *sender) reactionAdd(ctx context.Context, messageID, emoji string) (string, error) {
	var reactionID string
	err := s.guard("reaction", func(client *lark.Client) error {
		response, err := client.Im.MessageReaction.Create(ctx, larkim.NewCreateMessageReactionReqBuilder().
			MessageId(messageID).
			Body(larkim.NewCreateMessageReactionReqBodyBuilder().
				ReactionType(larkim.NewEmojiBuilder().EmojiType(emoji).Build()).
				Build()).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		if response.Data == nil || response.Data.ReactionId == nil {
			return fmt.Errorf("feishu returned no reaction id")
		}
		reactionID = *response.Data.ReactionId
		return nil
	})
	return reactionID, err
}

// reactionRemove takes back one reaction the app placed itself. Feishu reports "not found" for a
// reaction somebody else's hand already removed, which is the outcome the caller wanted anyway.
func (s *sender) reactionRemove(ctx context.Context, messageID, reactionID string) error {
	return s.guard("reaction removal", func(client *lark.Client) error {
		response, err := client.Im.MessageReaction.Delete(ctx, larkim.NewDeleteMessageReactionReqBuilder().
			MessageId(messageID).
			ReactionId(reactionID).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		return nil
	})
}

// senderOf answers "did we write this?" — the one fact the bridge reads back from Feishu, used to
// tell a person quoting our answer from a person quoting themselves.
func (s *sender) senderOf(ctx context.Context, messageID string) (openID, appID, senderType string, err error) {
	err = s.guard("sender lookup", func(client *lark.Client) error {
		openID, appID, senderType = "", "", ""
		response, err := client.Im.Message.Get(ctx, larkim.NewGetMessageReqBuilder().
			MessageId(messageID).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		if response.Data == nil || len(response.Data.Items) == 0 || response.Data.Items[0] == nil {
			return fmt.Errorf("message %s not found", messageID)
		}
		message := response.Data.Items[0]
		if message.Sender == nil {
			return nil
		}
		// For an app-sent message Feishu fills `id` with the app id and puts the bot's open id in
		// open_bot_id; for a person `id` is the open id itself. The bridge needs both to answer "did we
		// write this?" without reading the body.
		openID, appID, senderType = pointerValue(message.Sender.OpenBotId), pointerValue(message.Sender.Id), pointerValue(message.Sender.SenderType)
		return nil
	})
	return openID, appID, senderType, err
}

func (s *sender) resource(ctx context.Context, messageID, fileKey, kind string) (io.Reader, string, error) {
	if kind == "" {
		kind = "image"
	}
	var reader io.Reader
	var name string
	err := s.guard("download", func(client *lark.Client) error {
		response, err := client.Im.MessageResource.Get(ctx, larkim.NewGetMessageResourceReqBuilder().
			MessageId(messageID).
			FileKey(fileKey).
			Type(kind).
			Build())
		if err != nil {
			return err
		}
		if !response.Success() {
			return &feishuError{code: response.Code, msg: response.Msg}
		}
		// Only the first attempt's body is handed back: a retried download is a fresh stream.
		reader, name = response.File, response.FileName
		return nil
	})
	return reader, name, err
}

// bot is who we are: the bridge drops an @ of this open id from the text, and compares it with a
// quoted message's sender. bot/v3/info is not generated in the SDK, so it goes through the raw API.
func (s *sender) botIdentity(ctx context.Context) (openID, name string, err error) {
	err = s.guard("bot identity", func(client *lark.Client) error {
		openID, name = "", ""
		response, err := client.Get(ctx, "/open-apis/bot/v3/info", nil, larkcore.AccessTokenTypeTenant)
		if err != nil {
			return err
		}
		var body struct {
			Code int `json:"code"`
			Bot  struct {
				OpenID  string `json:"open_id"`
				AppName string `json:"app_name"`
			} `json:"bot"`
		}
		if err := json.Unmarshal(response.RawBody, &body); err != nil {
			return err
		}
		if body.Code != 0 {
			return &feishuError{code: body.Code, msg: "bot info failed"}
		}
		openID, name = body.Bot.OpenID, body.Bot.AppName
		return nil
	})
	return openID, name, err
}

// cardCreate creates a CardKit 2.0 card entity and returns its card_id.
func (s *sender) cardCreate(ctx context.Context, cardJSON string) (string, error) {
	var cardID string
	err := s.guard("cardkit create", func(client *lark.Client) error {
		response, err := client.Post(ctx, "/open-apis/cardkit/v1/cards", map[string]any{
			"type": "card_json",
			"data": cardJSON,
		}, larkcore.AccessTokenTypeTenant)
		if err != nil {
			return err
		}
		var body struct {
			Code int    `json:"code"`
			Msg  string `json:"msg"`
			Data struct {
				CardID string `json:"card_id"`
			} `json:"data"`
		}
		if err := json.Unmarshal(response.RawBody, &body); err != nil {
			return err
		}
		if body.Code != 0 {
			return &feishuError{code: body.Code, msg: body.Msg}
		}
		if body.Data.CardID == "" {
			return fmt.Errorf("feishu returned no card_id")
		}
		cardID = body.Data.CardID
		return nil
	})
	return cardID, err
}

func checkCardKitResp(response *larkcore.ApiResp) error {
	var body struct {
		Code int    `json:"code"`
		Msg  string `json:"msg"`
	}
	if err := json.Unmarshal(response.RawBody, &body); err != nil {
		return err
	}
	if body.Code != 0 {
		return &feishuError{code: body.Code, msg: body.Msg}
	}
	return nil
}

// cardStreamContent streams incremental text to one markdown element of a CardKit 2.0 card.
func (s *sender) cardStreamContent(ctx context.Context, cardID, elementID, content string, sequence int, uuid string) error {
	return s.guard("cardkit stream", func(client *lark.Client) error {
		payload := map[string]any{
			"content":  content,
			"sequence": sequence,
		}
		if uuid != "" {
			payload["uuid"] = uuid
		}
		response, err := client.Put(ctx, fmt.Sprintf("/open-apis/cardkit/v1/cards/%s/elements/%s/content", cardID, elementID), payload, larkcore.AccessTokenTypeTenant)
		if err != nil {
			return err
		}
		return checkCardKitResp(response)
	})
}

// cardUpdate replaces an entire CardKit 2.0 card entity (used to settle streaming cards).
func (s *sender) cardUpdate(ctx context.Context, cardID, cardJSON string, sequence int, uuid string) error {
	return s.guard("cardkit update", func(client *lark.Client) error {
		payload := map[string]any{
			"card": map[string]any{
				"type": "card_json",
				"data": cardJSON,
			},
			"sequence": sequence,
		}
		if uuid != "" {
			payload["uuid"] = uuid
		}
		response, err := client.Put(ctx, fmt.Sprintf("/open-apis/cardkit/v1/cards/%s", cardID), payload, larkcore.AccessTokenTypeTenant)
		if err != nil {
			return err
		}
		return checkCardKitResp(response)
	})
}

// cardSettings updates CardKit 2.0 card config settings (e.g., closing streaming_mode).
func (s *sender) cardSettings(ctx context.Context, cardID, settingsJSON string, sequence int, uuid string) error {
	return s.guard("cardkit settings", func(client *lark.Client) error {
		payload := map[string]any{
			"settings": settingsJSON,
			"sequence": sequence,
		}
		if uuid != "" {
			payload["uuid"] = uuid
		}
		response, err := client.Patch(ctx, fmt.Sprintf("/open-apis/cardkit/v1/cards/%s/settings", cardID), payload, larkcore.AccessTokenTypeTenant)
		if err != nil {
			return err
		}
		return checkCardKitResp(response)
	})
}

func pointerValue(pointer *string) string {
	if pointer == nil {
		return ""
	}
	return *pointer
}
