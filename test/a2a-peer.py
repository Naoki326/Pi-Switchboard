import asyncio
import socket
import sys

import uvicorn
from a2a.helpers.proto_helpers import (
    new_artifact, new_data_part, new_message, new_raw_part, new_text_part,
    new_url_part,
)
from a2a.server.agent_execution import AgentExecutor
from a2a.server.request_handlers.default_request_handler_v2 import DefaultRequestHandlerV2
from a2a.server.routes.agent_card_routes import create_agent_card_routes
from a2a.server.routes.jsonrpc_routes import create_jsonrpc_routes
from a2a.server.tasks.inmemory_task_store import InMemoryTaskStore
from a2a.types.a2a_pb2 import (
    AgentCapabilities, AgentCard, AgentInterface, AgentSkill, Task, TaskArtifactUpdateEvent,
    TaskState, TaskStatus, TaskStatusUpdateEvent,
)
from starlette.applications import Starlette


class SyntheticPeer(AgentExecutor):
    def __init__(self, origin):
        self.origin = origin
        self.release = asyncio.Event()

    async def execute(self, context, events):
        command = context.get_user_input()
        if command in {'reply', 'release'}:
            if command == 'release':
                self.release.set()
            await events.enqueue_event(new_message(
                context_id=context.context_id,
                parts=[new_text_part('reply to ' + context.message.message_id), new_data_part(None)],
            ))
            return
        await events.enqueue_event(Task(
            id=context.task_id, context_id=context.context_id,
            status=TaskStatus(state=TaskState.TASK_STATE_WORKING),
            history=[context.message],
        ))
        if command != 'produce artifact':
            await asyncio.Event().wait()
            return
        await self.release.wait()
        artifact = new_artifact(name='Synthetic report', artifact_id='fixture-report', parts=[
            new_text_part('verified report', media_type='text/plain'),
            new_data_part({'input': context.message.message_id, 'verified': True}),
            new_raw_part(b'\x00\x80\xff', filename='sample.bin'),
            new_url_part(self.origin + '/never-fetch', filename='external.txt'),
            new_data_part(None),
        ])
        await events.enqueue_event(TaskArtifactUpdateEvent(
            task_id=context.task_id, context_id=context.context_id, artifact=artifact,
        ))
        await self.update(context, events, TaskState.TASK_STATE_COMPLETED)

    async def cancel(self, context, events):
        await self.update(context, events, TaskState.TASK_STATE_CANCELED)

    async def update(self, context, events, state):
        await events.enqueue_event(TaskStatusUpdateEvent(
            task_id=context.task_id, context_id=context.context_id,
            status=TaskStatus(
                state=state,
                message=new_message(
                    task_id=context.task_id, context_id=context.context_id,
                    parts=[new_text_part('worker finished')],
                ),
            ),
        ))


async def main():
    with socket.socket() as sock:
        sock.bind(('127.0.0.1', 0))
        sock.listen()
        origin = f'http://127.0.0.1:{sock.getsockname()[1]}'
        card = AgentCard(
            name='Independent Python peer', description='Synthetic A2A test peer',
            version='1', capabilities=AgentCapabilities(),
            supported_interfaces=[AgentInterface(
                url=origin + '/rpc', protocol_binding='JSONRPC', protocol_version='1.0',
                tenant='interop',
            )],
            default_input_modes=['text/plain'], default_output_modes=['text/plain'],
            skills=[AgentSkill(id='synthetic', name='Synthetic', description='Test replies', tags=['test'])],
        )
        handler = DefaultRequestHandlerV2(SyntheticPeer(origin), InMemoryTaskStore(), card)
        app = Starlette(routes=create_agent_card_routes(card) + create_jsonrpc_routes(handler, '/rpc'))
        server = uvicorn.Server(uvicorn.Config(app, log_level='warning'))
        print(origin, flush=True)

        async def stop_on_eof():
            await asyncio.to_thread(sys.stdin.buffer.read)
            server.should_exit = True

        async with asyncio.TaskGroup() as tasks:
            tasks.create_task(stop_on_eof())
            await server.serve(sockets=[sock])


if __name__ == '__main__':
    asyncio.run(main())
