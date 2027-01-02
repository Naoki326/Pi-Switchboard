import { Role, type Message, type Part } from '@a2a-js/sdk'

export function agentMessage(contextId: string, text: string, role = Role.ROLE_USER): Message {
  return { contextId, messageId: crypto.randomUUID(), role, parts: [textPart(text)],
    extensions: [], referenceTaskIds: [], taskId: '', metadata: undefined }
}

export function textPart(text: string): Part & { content: NonNullable<Part['content']> } {
  return { content: { $case: 'text', value: text }, filename: '', mediaType: 'text/plain', metadata: undefined }
}

export function messageText(message?: Pick<Message, 'parts'>) {
  return message?.parts.flatMap(({ content }) => content?.$case === 'text' ? [content.value] : []).join('\n') ?? ''
}
