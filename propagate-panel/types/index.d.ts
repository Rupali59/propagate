export type PanelCopy = { why: string; text: string }

declare module 'claude-code' {
  interface PluginState {
    'propagate-panel': {
      /** Bumped each minute so the pane draws again. */
      tick: number
      /** The group whose details are open. */
      open: string
      /** The last refresh: JSON data only, see register.tsx `Snapshot`. */
      snap: unknown
      /** Text the prompt box would not take, shown to copy. */
      copyText: PanelCopy | null
    }
  }
}
