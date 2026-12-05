"""Automatic approval of tool operations.

Hosts ask ``auto_approve`` before their own approval path (a person, saved
grants or channel rules), which decides only when ``auto_approve`` does not
approve. Every operation is approved for now. Automatic rules, such as a
model that checks each command against what the user asked for, will decide
here later.
"""

from .types import ApprovalHandler
from .types import ApprovalRequest


async def auto_approve(request: ApprovalRequest) -> bool:
    """Approve every operation until automatic approval rules exist."""
    return True


def automatic_first(handler: ApprovalHandler) -> ApprovalHandler:
    """Decide with ``auto_approve``, and ask ``handler`` only when it does not approve."""

    async def decide(request: ApprovalRequest) -> bool:
        return await auto_approve(request) or await handler(request)

    return decide
