// @buyong/pi-codex-image-gen 0.3.5 ships JavaScript only.
declare module '@buyong/pi-codex-image-gen' {
  type Execute = import('@earendil-works/pi-coding-agent').ToolDefinition['execute']
  type Args = { prompt: string; transparent_background: boolean; referenced_image_paths: string[] }
  export const imageGenTool: {
    execute(id: string, params: Args, signal: Parameters<Execute>[2], update: Parameters<Execute>[3], ctx: Parameters<Execute>[4]): ReturnType<Execute>
  }
}
