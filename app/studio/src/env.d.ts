declare const __OBOT_API__: string;
declare const __OBOT_AHP__: string;

interface Window {
  /** Injected by app/studio/serve.ts; routes /v1 and /ahp through the Studio origin. */
  __OBOT_SAME_ORIGIN__?: boolean;
}
