/**
 * Exchanges the token of a browser login for a master token.
 *
 * 1. Open https://accounts.google.com/EmbeddedSetup in a browser and log in.
 * 2. Click "I agree". The page may then load forever, which is fine.
 * 3. Open the developer tools, and copy the value of the `oauth_token` cookie
 *    (it starts with `oauth2_4/`).
 * 4. Run this with the token. It is only valid for a short time, and only once.
 *
 *   GKEEP_EMAIL=you@gmail.com GKEEP_OAUTH_TOKEN=oauth2_4/... node examples/master-token.ts
 *
 * The master token that is printed gives full access to the Google account,
 * and it does not expire. Treat it as you would the password.
 */
import { NodeRuntime } from "@effect/platform-node"
import { Config, Console, Effect, Layer, Redacted } from "effect"
import { FetchHttpClient } from "effect/http"
import { GpsOAuth, KeepAuth } from "../src/index.ts"

const program = Effect.gen(function*() {
  const masterToken = yield* KeepAuth.KeepAuth.exchangeToken({
    email: yield* Config.String("GKEEP_EMAIL"),
    oauthToken: yield* Config.Redacted("GKEEP_OAUTH_TOKEN")
  })
  yield* Console.log(Redacted.value(masterToken))
})

program.pipe(
  Effect.provide(GpsOAuth.GpsOAuth.layer.pipe(Layer.provide(FetchHttpClient.layer))),
  NodeRuntime.runMain
)
