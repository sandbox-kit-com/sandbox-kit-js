# Changelog

## Unreleased

- (EN) iot: `Device` — hello, sync, waiting, sending again without doubling, tokens
- (JA) iot: `Device`（名乗り、同期、待ち受け、二重にならない送り直し、トークン）
- (EN) iot: `App` — read channels, follow records, states and variables with one wait, commands and their results
- (JA) iot: `App`（チャネルを読む、1本の待ち受けで変化を受け取る、指示と結果）
- (EN) iot: `app.files` and `device.files` put, read, list and delete what is larger than a value
- (JA) iot: 大きなものを扱う `app.files`・`device.files`（波形や画像を置く、読む、並べる、消す）
- (EN) iot: `key` signs hello with a P-256 key instead of showing a token
- (JA) iot: `key` で、トークンの代わりに P-256 の鍵で名乗りに署名する
- (EN) iot: `certificate` shows a certificate of the key, gets it and renews it
- (JA) iot: `certificate` で、鍵の証明書をもらい、それで名乗り、期限の前に取り直す
- (EN) iot: `Gateway` carries others that cannot reach the server themselves (BLE, LoRa)
- (JA) iot: 自分ではつながらないもの（BLE、LoRa）の代わりに送り、受け取る `Gateway`
