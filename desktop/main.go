package main

import (
	"log"

	"github.com/egoist/mygo"
)

func main() {
	mygo.App.WhenReady(func() {
		mygo.NewWindow(mygo.WindowOptions{
			Title:           "PiLot Workbench",
			Width:           1360,
			Height:          860,
			MinWidth:        900,
			MinHeight:       600,
			BackgroundColor: "#09090b",
			StateKey:        "main",
			URL:             "/",
		})
	})
	if err := mygo.App.Run(); err != nil {
		log.Fatal(err)
	}
}
