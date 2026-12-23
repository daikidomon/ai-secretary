#!/bin/bash
# Orca で bot を作ったあとに1回だけ実行する。定時の仕事を登録する。
#   ./setup-automations.sh          朝・昼・夕方の3つ
#   ./setup-automations.sh gmail    顧客からの新着メールの即時通知（Orca の Google 接続が済んでから）
# 通知する差出人は clients.json の mail と local.json の notifyFrom。bot の名前は環境変数 BOT で変えられる。
set -euo pipefail
ROOT="$(cd "$(dirname "$0")" && pwd)"
BOT="${BOT:-AI秘書}"
DOC="$ROOT/SECRETARY.md"
existing="$(orca automations list)"
add() { # 名前, 残りは orca automations create の引数
  local name="$1"; shift
  if grep -qF "$name" <<<"$existing"; then echo "登録済み: $name"; return; fi
  orca automations create --bot "$BOT" --name "$name" --timezone Asia/Tokyo --runs-in chat "$@"
}
if [ "${1:-}" = gmail ]; then
  from="$(node -e '
    const read = (f) => JSON.parse(require("fs").readFileSync(`${process.argv[1]}/${f}`, "utf8"));
    console.log([...read("local.json").notifyFrom, ...read("clients.json").flatMap((c) => c.mail)].join(","))' "$ROOT")"
  add "秘書: 顧客の新着メール" --on "gmail.new_email from=$from" \
    --prompt "$DOC を読み、届いたメール1通だけを「登録の基準」に沿って台帳に反映する。返信が必要なら下書きを作り、送信はしない。報告は、顧客名・用件・期限を2行以内で書く。"
  exit
fi
add "秘書: 朝の報告" --trigger "30 8 * * 1-5" --prompt "$DOC を読み、「朝（平日 8:30）」の手順を実行して報告する。送信はせず、下書きまでにする。"
add "秘書: 昼の確認" --trigger "0 13 * * 1-5" --prompt "$DOC を読み、「昼（平日 13:00）」の手順を実行する。送信はせず、下書きまでにする。"
add "秘書: 夕方の確認" --trigger "30 17 * * 1-5" --prompt "$DOC を読み、「夕方（平日 17:30）」の手順を実行して報告する。送信はせず、下書きまでにする。"
