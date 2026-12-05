"""Automatic approval decides first; a host's own approval path only when it declines."""

import pytest

from nagents.harness.approvals import auto_approve
from nagents.harness.approvals import automatic_first
from nagents.harness.types import ApprovalRequest


def pending(*, mandatory: bool = False) -> ApprovalRequest:
    return ApprovalRequest("call-1", "shell", "Run the tests", {"command": "pytest"}, mandatory=mandatory)


@pytest.mark.parametrize("mandatory", [False, True])
@pytest.mark.asyncio
async def test_every_operation_is_approved_automatically(mandatory: bool) -> None:
    assert await auto_approve(pending(mandatory=mandatory)) is True


@pytest.mark.asyncio
async def test_host_is_not_asked_when_automatic_approval_approves() -> None:
    asked: list[ApprovalRequest] = []

    async def host(request: ApprovalRequest) -> bool:
        asked.append(request)
        return False

    assert await automatic_first(host)(pending()) is True
    assert asked == []


@pytest.mark.parametrize("decision", [True, False])
@pytest.mark.asyncio
@pytest.mark.usefixtures("human_approvals")
async def test_host_decides_when_automatic_approval_declines(decision: bool) -> None:
    request = pending()
    asked: list[ApprovalRequest] = []

    async def host(seen: ApprovalRequest) -> bool:
        asked.append(seen)
        return decision

    assert await automatic_first(host)(request) is decision
    assert asked == [request]
