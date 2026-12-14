declare module 'marked-terminal' {
  interface TerminalRendererOptions {
    tab?: number;
    reflowText?: boolean;
    width?: number;
    [key: string]: unknown;
  }

  class TerminalRenderer {
    constructor(options?: TerminalRendererOptions);
  }

  export default TerminalRenderer;
}