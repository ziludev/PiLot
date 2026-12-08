import { defineConfig } from "mygo-cli";

export default defineConfig({
  name: "PiLot Workbench",
  identifier: "com.pilot.workbench",
  version: "0.1.0",
  devUrl: "http://localhost:5173",
  devCommand: "npm --prefix ../web run dev",
  buildCommand: "npm --prefix ../web run build",
  frontendDist: "../web/dist",
  bindings: "../web/src/lib/mygo.ts",
  out: "build",
});
