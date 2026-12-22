from __future__ import annotations

from pathlib import Path
from typing import Annotated, TypedDict

from holon.app import Context, ToolError, define_app, destructive, read
from pydantic import Field

import orders


class Greeting(TypedDict):
    result: str


class Count(TypedDict):
    open: int


class Removed(TypedDict):
    removed: str


@read(page=True)
def greet(name: Annotated[str, Field(description="Who to greet.")]) -> Greeting:
    """Greet someone by name."""
    return {"result": f"Hello, {name}!"}


@read
def count() -> Count:
    """Count the open orders."""
    return {"open": orders.count()}


def owns(ctx: Context, id: str) -> bool:
    return ctx.principal is not None and orders.is_owner(id, ctx.principal)


@destructive(authorize=owns, confirm=lambda id: f"Remove order {id}? This cannot be undone.")
def remove(id: Annotated[str, Field(description="The order's id.")]) -> Removed:
    """Remove an order."""
    if not orders.remove(id):
        raise ToolError(f"There is no order {id}.")
    return {"removed": id}


server = define_app(
    "com.example/orders",
    version="0.1.0",
    description="The orders app",
    functions=[greet, count, remove],
    page=Path(__file__).parent / "dist",
)
