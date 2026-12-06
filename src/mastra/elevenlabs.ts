import { ElevenLabsClient } from '@elevenlabs/elevenlabs-js'

// Server-side only: never import this from browser code (pages, components, src/pose),
// or the API key would be bundled into the client.
//
// Nothing in this project loads .env on its own yet, so pull it in here when the key
// isn't already in the environment. Existing environment variables are not overridden.
if (!process.env.ELEVENLABS_API_KEY) {
  try {
    process.loadEnvFile()
  } catch {
    // no .env in the working directory: the SDK reports the missing key on first use
  }
}

/** Shared ElevenLabs client; reads ELEVENLABS_API_KEY from the environment. */
export const elevenlabs = new ElevenLabsClient()
