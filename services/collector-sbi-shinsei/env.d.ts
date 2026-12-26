// Wrangler generates all configured bindings in worker-configuration.d.ts.
// The relay token is not present in wrangler.jsonc, so this declaration only
// augments the generated Env with its name.
interface Env {
  RELAY_TOKEN: string;
}
