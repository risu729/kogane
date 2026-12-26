export function renderUi(options: { nonce: string }): string {
  return `<!doctype html>
<html lang="ja">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>SMBC Direct backfill</title>
  <style nonce="${options.nonce}">
    :root{color-scheme:light dark;font-family:ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif}
    body{max-width:760px;margin:0 auto;padding:32px 20px 64px;background:#f5f6f8;color:#17202a}
    main{background:#fff;border:1px solid #dde2e7;border-radius:18px;padding:28px;box-shadow:0 8px 30px #16202a12}
    h1{font-size:1.55rem;margin:0 0 8px}p{line-height:1.6}.muted{color:#607080}
    .actions{display:flex;flex-wrap:wrap;gap:10px;margin-top:24px}.button{font:inherit;font-weight:700;padding:11px 17px;border:0;border-radius:11px;cursor:pointer;background:#087f5b;color:#fff}.button.secondary{background:#334155}.button:disabled{opacity:.5;cursor:not-allowed}
    #qr{display:none;margin:24px 0;padding:18px;border:1px solid #d8dee5;border-radius:14px;text-align:center;background:#fff;color:#17202a}#qr img{width:min(320px,100%);height:auto}#qr a{word-break:break-all}
    #status{white-space:pre-wrap;background:#f0f3f5;border-radius:12px;padding:14px;margin-top:20px;min-height:4em}
    @media(max-width:560px){main{padding:20px}}
    @media(prefers-color-scheme:dark){body{background:#111827;color:#e5e7eb}main{background:#18212f;border-color:#334155}.muted{color:#a9b5c3}#status{background:#111827}}
  </style>
</head>
<body>
<main>
  <h1>SMBC Direct backfill</h1>
  <p class="muted">QRを生成し、三井住友銀行アプリで承認後に、取得可能な全期間を収集します。送金操作は実装していません。</p>
  <div class="actions">
    <button class="button" id="generate" type="button">QRを生成</button>
    <button class="button secondary" id="finish" type="button" disabled>承認済み・backfill開始</button>
    <button class="button secondary" id="publish" type="button" hidden>保存済み明細の取り込みを再試行</button>
  </div>
  <section id="qr">
    <img id="qr-image" alt="SMBCアプリ承認用QRコード">
    <p><a id="app-link">この端末でSMBCアプリを開く</a></p>
    <p class="muted" id="expires"></p>
  </section>
  <div id="status" role="status" aria-live="polite">状態を取得しています…</div>
</main>
<script nonce="${options.nonce}">
const byId=(id)=>document.getElementById(id);
const status=byId("status");
const generate=byId("generate");
const finish=byId("finish");
const publish=byId("publish");
let timer=null;
const request=async(path,body)=>{
  const response=await fetch(path,{method:body?"POST":"GET",headers:body?{"content-type":"application/json","x-kogane-action":"1"}:{},body:body?JSON.stringify(body):undefined});
  const value=await response.json();
  if(!response.ok)throw new Error(value.errorCode||"request_failed");
  return value;
};
// The screen explains only known outcomes. Never echo an exception or infer
// a service schedule from a generic unavailability response.
const errorText=(code)=>{
  if(code==="login-unavailable")return "保存済みのログイン情報を一時的に読み取れませんでした。1分ほど待って、もう一度QRを生成してください。";
  if(/^login-[a-z]+$/.test(code)||code==="smbc_credentials_invalid")return "保存済みのログイン情報を利用できませんでした。設定の確認が必要です。";
  switch(code){
    case "transactions_service_time_unavailable":return "明細照会のサービス時間外です。";
    case "login_response_service_unavailable":return "銀行のサービスを一時的に利用できません。";
    case "approval_not_completed_generate_new_qr":
    case "challenge_missing":return "アプリの承認を確認できませんでした。新しいQRを生成して承認してください。";
    case "balance_inventory_incomplete":return "保存済みの円預金残高データに不整合があります。確認が必要です。";
    case "balance_rejected":
    case "balance_value_missing":return "円預金残高を取得できませんでした。";
    case "foreign_nonempty_unreviewed":return "外貨預金の明細は未確認の形式のため、取得できませんでした。";
    default:return "処理中にエラーが発生しました。取得状況を確認してください。";
  }
};
const showProgress=(progress)=>{
  const labels={idle:"未開始",waiting_for_approval:"アプリ承認待ち",running:"取得中",success:"取得完了",partial:"一部取得",failed:"失敗"};
  const lines=["状態: "+(labels[progress.phase]||progress.phase)];
  if(progress.runId)lines.push("Run ID: "+progress.runId);
  if(progress.totalChunks)lines.push("期間: "+progress.completedChunks+" / "+progress.totalChunks);
  if(progress.phase!=="idle"&&progress.phase!=="waiting_for_approval")lines.push("明細: "+progress.transactionCount+"件", "保存物: "+progress.artifactCount+"件");
  const ended=["success","partial","failed"].includes(progress.phase);
  publish.hidden=!ended||progress.publicationStatus==="persisted";
  if(ended)lines.push("共有保存: "+(progress.publicationStatus==="persisted"?"完了（Koganeへの反映状況は別途確認）":progress.publicationStatus==="failed"?"失敗":"未確認"));
  if(progress.publicationErrorCode&&!publish.hidden)lines.push("共有保存は未完了です。保存済み明細の取り込みを再試行できます。");
  if(progress.coverageErrorCode==="coverage_day_not_finished")lines.push("取得範囲: 未完了（取得時点で終了していない日を含みます）","QRを新しく生成して承認し、backfillを開始してください。共有保存の再試行だけでは取得範囲は完了しません。");
  if(progress.lastErrorCode)lines.push(errorText(progress.lastErrorCode));
  if((progress.phase==="partial"||progress.phase==="failed")&&progress.completedChunks<progress.totalChunks&&progress.lastErrorCode==="transactions_service_time_unavailable"){
    lines.push("再開するには、サービス時間内に新しいQRを生成してアプリで承認してください。");
  }
  if(progress.logoutSucceeded===false)lines.push("銀行からのログアウトを確認できませんでした。");
  if(progress.manifestKey)lines.push("Manifest: "+progress.manifestKey);
  status.textContent=lines.join("\\n");
  if(progress.phase==="running")startPolling();else stopPolling();
};
const refresh=async()=>showProgress(await request("/api/status"));
const startPolling=()=>{if(!timer)timer=setInterval(()=>refresh().catch(showError),3000)};
const stopPolling=()=>{if(timer){clearInterval(timer);timer=null}};
const showError=(error)=>{status.textContent=errorText(error?.message)};
generate.addEventListener("click",async()=>{
  generate.disabled=true;status.textContent="QRを生成しています…";
  try{
    const result=await request("/api/start",{});
    byId("qr-image").src=result.qrSvgDataUrl;
    byId("app-link").href=result.appUrl;
    byId("expires").textContent="有効期限: "+new Date(result.expiresAt).toLocaleString("ja-JP");
    byId("qr").style.display="block";finish.disabled=false;
    status.textContent="SMBCアプリでQRを承認してください。承認後、backfill開始を押します。有効期限内の再生成は同じQRを返します。";
  }catch(error){showError(error)}finally{generate.disabled=false}
});
finish.addEventListener("click",async()=>{
  finish.disabled=true;status.textContent="承認を確認しています…";
  try{
    const result=await request("/api/finish",{});
    showProgress(result.progress);
    if(result.phase==="waiting_for_approval")finish.disabled=false;
  }catch(error){showError(error);finish.disabled=false}
});
publish.addEventListener("click",async()=>{
  publish.disabled=true;status.textContent="保存済み明細の取り込みを再試行しています…";
  try{showProgress(await request("/api/publish",{}))}catch(error){showError(error)}finally{publish.disabled=false}
});
refresh().catch(showError);
</script>
</body>
</html>`;
}
