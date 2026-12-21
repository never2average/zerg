# tracker

The local TODO list tracker: what one device keeps for each harness it acts as. One JSON file per harness, readable only by the user.

- **mirror**: the harness's TODO list and its function's inbox, as the API plane last gave them.
- **notes**: working items the harness keeps for itself. They never leave the device.
- **outbox**: TODOs raised while the API plane was out of reach, sent in order when it is back. One the platform refuses is kept, with the reason, and not sent again.

The platform stays the source of truth for TODOs. The package imports nothing outside Node, so the harness carries it into pi's extension directory as a single file.
