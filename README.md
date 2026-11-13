# cf-gantt

Confluence（Server / Data Center）のページに埋め込むガントチャート。

## 設置

1. `cf-gantt.js` をページに添付する
2. `confluence-macro.html` の内容を HTML マクロに貼る
3. `data-editors` / `data-editor-groups` を実際のユーザー名・グループ名に書き換える

JS を差し替えたときは、マクロ側の `cf-gantt.js?v=3` の数字を上げてブラウザのキャッシュを更新する。

## 設定（マクロの div の属性）

| 属性 | 内容 |
| --- | --- |
| `data-cf-gantt` | 保存キー名。同じページに複数置く場合は別名にする |
| `data-editors` | 編集できるユーザー名（カンマ区切り） |
| `data-editor-groups` | 編集できるグループ名（カンマ区切り） |
| `data-notify` | `"true"` で保存時にウォッチャーへ通知（既定はマイナー編集） |
| `data-edit-check` | `"none"` でページ編集ボタンの有無による判定を省略 |
| `data-height` | 最大の高さ(px)。既定 560 |

`data-editors` と `data-editor-groups` を両方省略すると、ページを編集できる全員が編集者になる。

## 保存

「保存」ボタンでページの Content Properties を更新し、本文は変えずにページの新しい版を作って更新履歴にコメントを残す。
