# scrcpy-server

`scrcpy-server-v3.3.4.jar` is the unmodified official scrcpy server from
[Genymobile/scrcpy v3.3.4](https://github.com/Genymobile/scrcpy/releases/tag/v3.3.4).

- Source: `https://github.com/Genymobile/scrcpy/releases/download/v3.3.4/scrcpy-server-v3.3.4`
- Size: 90,980 bytes
- SHA-256: `8588238c9a5a00aa542906b6ec7e6d5541d9ffb9b5d0f6e1bc0e365e2303079e`
- License: Apache-2.0 (full text in [`LICENSE-scrcpy`](LICENSE-scrcpy))

The server version passed to `app_process` must exactly match this jar. To use a
different 3.x version, set `SCRCPY_SERVER_VERSION` and `SCRCPY_SERVER_JAR` and
verify that the protocol still matches `server/src/protocol.js`.

Download again with:

```bash
npm run fetch-server -- --force
```
