# vault

The local key vault: where one device keeps the secrets its harness needs. That is the key to the API plane, and whatever else the person adds (model provider keys, credentials for their own function's systems).

It is one encrypted file (AES-256-GCM) and works the same on macOS, Linux and Windows: it uses only Node's crypto, no keychain or keyring. The key that seals it is either derived from a passphrase you choose, in which case nothing on the disk can open it, or a random key kept beside it in a file only you can read, which protects against the vault file being copied alone and no more.

Nothing in the vault is sent to the platform.
