// @buyong/pi-codex-image-gen 0.3.5 ships JavaScript only.
declare module '@buyong/pi-codex-image-gen' {
  type Execute = import('@earendil-works/pi-coding-agent').ToolDefinition['execute']
  type Args = { prompt: string; transparent_background: boolean; referenced_image_paths: string[] }
  type ToolContext = Parameters<Execute>[4]
  type ImageContext = {
    sessionManager: Pick<ToolContext['sessionManager'], 'getSessionId'>
    modelRegistry: Pick<ToolContext['modelRegistry'], 'getProviderAuth' | 'getProvider'>
  }
  export const imageGenTool: {
    execute(id: string, params: Args, signal: Parameters<Execute>[2], update: Parameters<Execute>[3], ctx: ImageContext): ReturnType<Execute>
  }
}
