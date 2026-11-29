/** Default public discovery relays synchronized with `@soytec/runtime/nostr/discovery-relays.json`. */
export const DEFAULT_PUBLIC_RELAYS: readonly string[] = [
  "wss://relay.primal.net",
  "wss://relay.nos.social",
  "wss://relay.nostr.net",
  "wss://nostr.oxtr.dev",
  "wss://nostr-01.yakihonne.com",
  "wss://relay.nostr.wirednet.jp"
] as const;

export default DEFAULT_PUBLIC_RELAYS;
