import asyncio

import pytest
from holon.testing import ToolCallError, accept, connect

from server import count, greet, remove, server


def test_the_functions_called_as_their_clients_call_them() -> None:
    async def calls() -> None:
        async with connect(server, principal={"subject": "ada"}) as ada:
            assert await ada.call(greet, name="Ada") == {"result": "Hello, Ada!"}
            assert await ada.call(count) == {"open": 3}
            with pytest.raises(ToolCallError, match="not allowed"):
                await ada.call(remove, id="eve-1")
            with pytest.raises(ToolCallError, match="not allowed"):
                await ada.as_(None).call(remove, id="ada-1")
            assert await ada.using(elicit=accept).call(remove, id="ada-1") == {"removed": "ada-1"}

    asyncio.run(calls())
