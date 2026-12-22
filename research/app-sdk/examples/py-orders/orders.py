from holon.context import Principal

_orders = {"ada-1": "ada", "ada-2": "ada", "eve-1": "eve"}


def is_owner(id: str, principal: Principal) -> bool:
    return _orders.get(id) == principal.subject


def remove(id: str) -> bool:
    return _orders.pop(id, None) is not None


def count() -> int:
    return len(_orders)
