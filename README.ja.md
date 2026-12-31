# sandbox-kit（JavaScript）

[English](README.md)

[Sandbox Kit](https://sandbox-kit.com/)（クラウドのサービスを、無料・登録なしで試して学ぶ場所）のクライアントライブラリです。ブラウザと Node.js（20 以上）で動き、ほかのパッケージに頼りません。

今入っているのは、[IoT Sandbox Kit](https://iot.sandbox-kit.com/) の **`sandbox-kit/iot`** です。デバイスになる `Device` と、デバイスを相手にするプログラムの `App` があります。管理画面の仮想デバイスもこのライブラリで動いているので、画面で見た動きが、そのままあなたのプログラムの動きです。

> 0.x のあいだは、名前が変わることがあります。Sandbox Kit は、保存も稼働も約束しません。仕事には使わないでください。
>
> 送るのは、人に見られても大丈夫なデータだけにします。本物の名前・住所・連絡先や、自分で撮った写真（撮った場所が入っていることがあります）は使わず、作り物で試します。くわしくは[入れてよいもの、だめなもの](https://sandbox-kit.com/guide/#data)にあります。

## 試す

1. [iot.sandbox-kit.com](https://iot.sandbox-kit.com/) でワークスペースを作り、チャネル `room` を作成する。
2. `npm install sandbox-kit`
3. ワークスペースの ID を入れて、動かす:

```js
import { Device } from 'sandbox-kit/iot';

const device = new Device({
  url: 'https://iot.sandbox-kit.com/v1/w/<ID>',
  hardwareId: 'my-first-lamp', // 再起動しても同じ値にする
  hardware: 'node',
});

device.on('hello', (name) => console.log('名前は', name));
device.on('desired', (state) => {          // 画面で決めた、あるべき状態
  console.log('LED', state.led);
  device.report({ led: state.led });       // そうなったことを知らせる
});
device.onCommand('beep', (command) => {    // 返した値が、コマンドの結果になる
  console.log('beep', command.args);
  return { beeped: true };
});
device.on('error', (e) => console.error(e.message));

device.start();
setInterval(() => device.send('room', { temperature: 20 + Math.random() * 5 }), 10_000);
```

ビルドの道具を使わないときは、1つのファイルを読み込みます。`SandboxKit` という名前で使えます。

```html
<script src="sandbox-kit-iot.js"></script> <!-- dist/sandbox-kit-iot.js -->
<script>const device = new SandboxKit.Device({ /* … */ });</script>
```

## ライブラリが受け持つこと

| 受け持つこと | 理由 |
|---|---|
| 名乗り（hello）と、一時トークンが切れたときの名乗り直し | 一時トークンは、わざと短くしてある。そのせいでレコードを失わない |
| 同期の間隔 | サーバーが決める（`next_sync`）。混んでいるときは、全台をゆっくりにできる |
| 誰かが操作しているあいだの待ち受け | 指示がすぐ届く。`send()` や `report()` をすると、待ち受けを切り上げて送る |
| 応答が届かなかったときの送り直し | 同じキーを付けて送る。レコードは二重にならず、コマンドは失われず、2回実行もしない |
| 計測時刻 | `send()` した時刻を、サーバーの時計に直して付ける。つながらないあいだにためたものも同じ |
| デバイストークンの保存 | 先に保存し、それから使う。使ったことで、サーバーは保存できたとわかる |

## 設定とメソッド

| 設定 | 既定 | |
|---|---|---|
| `url`、`hardwareId` | | 必ず要る |
| `hardware`、`firmwareVersion`、`info` | | 機種、版、そのほかの情報 |
| `deviceToken` | | 管理画面でデバイスを登録したとき |
| `provisioningToken` | | 最初の hello で、自分のデバイストークンを受け取る（自動登録） |
| `key` | なし | トークンの代わりに、鍵で名乗りに署名する（下） |
| `certificate` | なし | 鍵の証明書の置き場所。`load()` と `save(pem)`（下） |
| `store` | なし | `{ load(), save(token) }`。デバイストークンを、再起動しても残す |
| `wait` | `true` | 活発なあいだ、指示を待ち受ける |
| `batchMs` | `1000` | これより短い間隔の送信は、1回にまとめる |
| `maxRecords` | `1000` | つながらないあいだにためるレコードの数。超えたら古いものから捨て、`dropped` で知らせる |

| メソッド | |
|---|---|
| `start()`、`stop()` | 同期を続ける・止める |
| `send(channel, record)` | レコードを送る。前に測ったものなら `time` を付ける |
| `report(state)` | 今の状態を知らせる（合わせる。`null` で消す） |
| `event(type, data, level)`、`log(message, level)`、`info(values)` | イベント、デバイスログ、情報と診断 |
| `onCommand(name, handler)` | コマンドを受ける。`on('command', …)` と `result(id, status, result)` でもよい |
| `firmwareStatus(status, version)`、`trustReached(version)` | 更新の進み具合、つなげた信頼のセットの版 |
| `sync()`、`hello()` | 今すぐ1回だけ。止まっていても使える |

イベント: `desired`・`config`・`command`・`firmware`・`trust`・`hello`・`deviceToken`・`dropped`・`error`・`change`・`request`・`response`。

### 名乗りに鍵で署名する

ふだんはデバイストークンで足ります。鍵を使うと、秘密を一度も送りません。デバイスが名乗りに署名し、サーバーは公開鍵だけを持ちます。

```js
import { Device, createPrivateKey, loadPrivateKey } from 'sandbox-kit/iot';

const pem = saved ?? await createPrivateKey(); // 一度だけ作り、デバイスだけが読める所に残す
const device = new Device({ url, hardwareId: 'my-first-lamp', key: await loadPrivateKey(pem) });
```

最初の名乗りで、公開鍵をサーバーに知らせます。管理画面で認証を付ける（または `provisioningToken` を渡す）と、そのあとは、この鍵を持つものだけがそのデバイスとして名乗れます。`deviceKey(pair)` には、Web Crypto の鍵の組を渡せます（IndexedDB に置いた、取り出せない鍵など）。ページの中では、`https://` か `localhost` でだけ使えます。

`certificate` を渡すと、同じ鍵の証明書で名乗ります。証明書は、鍵がだれのものかを認証局が保証したもので、期限があります。デバイスは、認証できたあとに、ワークスペースの認証局へ頼んで証明書をもらい（1年有効）、渡された置き場所に置き、期限の3分の2が過ぎたら次をもらいます。期限が切れたり失効したりしたら、登録済みの鍵で名乗って、もらい直します。デバイスを締め出すときは、鍵も失効させます。

```js
const certificate = { load: () => localStorage.getItem('lamp-crt'), save: (pem) => localStorage.setItem('lamp-crt', pem) };
const device = new Device({ url, hardwareId: 'my-first-lamp', key: await loadPrivateKey(pem), certificate });
```

### ゲートウェイ

BLE や LoRa のセンサーのように、自分ではサーバーにつながらないものの代わりに送り、受け取ります。

```js
import { Gateway } from 'sandbox-kit/iot';

const gateway = new Gateway(device);
// 無線を受けるあなたのコードから呼ぶ
const heard = (address, celsius) => gateway.child(address, 'ble-thermo').send('cold', { temperature: celsius });
```

子は、サーバーでは1台ずつのデバイスになります。`child()` は、同じ ID ならいつも同じものを返し、`Device` と同じ `send()`・`report()`・`event()`・`log()`・`on()`・`onCommand()` を持ちます。値には、聞こえた時刻が付きます。値がなくても聞こえたときは、`heard()` を呼びます。1分聞こえない子は、送る中身に入れません。だから、止まった子はサーバーでもオフラインになります。先に、管理画面でゲートウェイのプロファイルの通信の型を「ゲートウェイ」にします。

## アプリ: 読む・変化を受け取る・指示する

反対側、つまりデバイスを相手にする、自分のページやスクリプトです。

```js
import { App } from 'sandbox-kit/iot';

const app = new App({ url: 'https://iot.sandbox-kit.com/v1/w/<ID>', key: '<API キー>' });

// 今の値と、変わるたびの値。いくつ登録しても、待ち受けは1本にまとめる
app.onRecord('room', (record) => console.log(record?.values.temperature));
app.onState('lamp', (state) => console.log('LED は', state.reported.led));

await app.setDesired('lamp', { led: 'on' });              // あるべき状態。再起動のあともそうなる
const command = await app.command('lamp', 'beep');        // 1回だけ
await command.finished();
console.log(command.status, command.result);              // done { beeped: true }
```

| メソッド | |
|---|---|
| `latest(channel)`、`records(channel, {from, to, limit})`、`allRecords(channel)`、`rollups(channel, {period, field})` | チャネルを読む |
| `state(device)`、`variable(name)` | デバイスのステート、共有の変数を読む |
| `send(channel, record)`、`setDesired(device, state)`、`setVariable(name, value)` | 書き込む |
| `command(device, name, args)`、`commandAll({tag}, name, args)`、`command.finished()` | 1回だけやってもらい、結果を待つ |
| `onRecord`、`onState`、`onVariable` | 変化を受け取る。どれも、やめる関数を返す。合わせて20個まで |
| `onError(listener)`、`close()` | エラーを受け取る、全部やめる |

チャネルは、閉じていなければキーなしで読めます。ステート・コマンド・変数には API キーが要ります（管理画面で、要る範囲だけを付けて作成します）。誰も操作していないデバイスへのコマンドは、次の同期で届くので、最大1分くらいかかります。ページが隠れているあいだは待ち受けません（サーバーの待ち受けの枠が少ないため）。もう一度見えたときに、そのあいだの分を読みます。`examples/panel.html` は、グラフとスイッチとボタンのあるページの見本です。

## ファイル

細かく測った波形や、画面に出す画像のような、値より大きなものです。`device.files` はデバイスの一時トークンで、`app.files` は API キーで読み書きします。

```js
const file = await device.files.put('pump1/latest.csv', blob);      // 文字列、Blob、ArrayBuffer、Uint8Array。同じ名前なら新しい版になる
const picture = await device.files.get('signage/menu.png');         // 型の付いた Blob
img.src = URL.createObjectURL(picture);
```

ほかに `info(name)`、`list({prefix, limit, cursor})`、`delete(name)` があります。デバイスの同期とは別に進み、失敗は `error` ではなく、呼んだところへ返ります。1つ 256 KB まで、全部で 20 MB・500個までです。考え方は、ガイド「[大きなデータを送る、画面に画像を出す](https://iot.sandbox-kit.com/docs/files.html)」にあります。

## 秘密の扱い

ページの中身は、見る人が全部読めます。公開するページに、デバイストークンや API キーを入れないでください。

## 開発

`npm install && npm test`。`test/scenarios/iot.json` に、デバイスがすることを順に書いてあります。Sandbox Kit のどのクライアントライブラリも、同じファイルで確かめます。原本はサーバーのリポジトリにあるので、変えたいときは issue で知らせてください。本物のサーバーで確かめるには、`SANDBOX_KIT_URL=https://iot.sandbox-kit.com/v1/w/<ID> npm test`（チャネル `room` のあるワークスペース）。

MIT License
