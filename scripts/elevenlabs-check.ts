import { loadEnvConfig } from "@next/env";
import { readElevenLabsConfig } from "../src/modules/elevenlabs/config";
import { ElevenLabsVoice } from "../src/providers/voice/elevenlabs";

loadEnvConfig(process.cwd(), true);
const { browser } = readElevenLabsConfig();
if (!browser) {
  console.error("Check ELEVENLABS_API_KEY, AUTH_SECRET and voice limits in .env.local.");
  process.exitCode = 1;
} else {
  const provider = new ElevenLabsVoice(browser.ELEVENLABS_API_KEY);
  void Promise.all((["models", "voices"] as const).map(async (name) => {
    try {
      const entries = await provider[name]();
      console.info(name, entries.length);
      if (!entries.length) process.exitCode = 1;
    } catch (error) {
      // Avoid logging SDK errors containing request headers or provider payloads.
      const status = error instanceof Error && ("status" in error ? error.status :
        "statusCode" in error ? error.statusCode : undefined);
      console.error(name, typeof status === "number" ? `HTTP ${status}` : "Check network connectivity and API response format.");
      process.exitCode = 1;
    }
  }));
}
