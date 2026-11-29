// Synthetic accounts index in the structure of the captures of 2026-11-20 and
// 2026-11-28 (ADR 0132): ids, names and amounts are made up.
import type { ArtifactMeta } from "../src/types.ts";

export const linkStatusMeta: ArtifactMeta = {
  id: 1,
  sourceId: "moneyforward-me",
  dataset: "accounts-index",
  artifactKey: "accounts.html",
  fetchUnitKey: null,
  runStatus: "success",
  runFailureCount: 0,
  statementState: null,
  period: null,
  url: null,
  mime: "text/html",
  fetchedAt: "2099-11-28T21:15:32.611Z",
  sha256: "a".repeat(64),
};

export const okStatus = (id: string, sentence = "正常", cls = "normal account-status") =>
  `<td class="${cls}" style="text-align: center;">
<img id="js-hidden-loading-${id}" style="display: none" src="/loading.gif" />
<span id="js-hidden-status-sentence-span-${id}" style="display: none">更新中</span>
<span id="js-status-sentence-span-${id}">
<span id="js-status-sentence-span-${id}">${sentence}</span>
</span>
</td>`;
export const errorStatus = (id: string, title: string, content: string) =>
  `<td>
<div data-popover-content="${content}" data-popover-title="${title}" style="display: inline-block">
<a href="/accounts/edit/${id}"></a>
<i class="icon-circle-arrow-right"></i>
${title}
<img src="/exclamation.gif" />
</div>
</td>`;
export const row = (id: string, fetched: string, status: string, registered = "2099/03/10") =>
  `<tr id="${id}">
<td class="service">
<a href="/accounts/show/${id}">Synthetic bank</a>
(
<a target="_blank" href="https://bank.example/login">本サイト</a>)
<br>
1234*****
<br>
</td>
<td class="number">
1,000円
</td>
<td class="created">
<p>
${registered}
</p>
<p>
${fetched}
</p>
</td>
${status}
<td style="text-align: center;"><input class="btn" type="submit" value="更新"></td>
<td style="text-align: center;"><form action="/accounts/edit/${id}" method="get"><input type="submit" value="編集"></form></td>
<td style="text-align: center;"><form action="/accounts" method="post"><input type="submit" value="削除"></form></td>
</tr>`;
const header = `<tr>
<th class="service">金融機関</th>
<th class="asset" style="text-align: center;">資産</th>
<th class="created">
登録日
<br>
（最終取得日）
</th>
<th class="status">更新状態</th>
<th class="recorrect" style="width: 60px;">
更新
</th>
<th class="edit">編集</th>
<th class="delete">削除</th>
</tr>`;
export const page = (rows: string[], extra = "") =>
  `<!DOCTYPE html><html><head><title>t</title></head><body>
<section class="common-account-table-container">
<table class="table table-striped" id="account-table">
${header}
${rows.join("\n")}
</table>
</section>${extra}
</body></html>`;

export const EXPIRED =
  "アクセス許可が失効したため連携を再設定していただく必要があります。 失敗日時：11/01 02:31";
// Table order differs from the sorted order, as on the real page.
export const standard = page([
  row("zzPrestia", "(11/26 16:56)", okStatus("zzPrestia")),
  row("mmShinsei", "(09/22 02:45)", errorStatus("mmShinsei", "設定エラー", EXPIRED)),
  row("AAsmbc", "(11/28 15:37)", okStatus("AAsmbc")),
  row("aaVpass", "(11/28 12:10)", okStatus("aaVpass")),
]);
