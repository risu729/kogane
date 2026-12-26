import { describe, expect, test } from "bun:test";
import { renderUi } from "../src/ui";

describe("renderUi", () => {
  test("emits syntactically valid inline JavaScript", () => {
    const html = renderUi({ nonce: "test-nonce" });
    const opening = html.indexOf('<script nonce="test-nonce">');
    const bodyStart = opening === -1 ? -1 : html.indexOf(">", opening) + 1;
    const closing = html.lastIndexOf("</script>");
    expect(opening).not.toBe(-1);
    expect(closing).toBeGreaterThan(bodyStart);
    expect(() => new Function(html.slice(bodyStart, closing))).not.toThrow();
  });

  test("does not expose date controls", () => {
    const html = renderUi({ nonce: "test-nonce" });
    expect(html).not.toContain('type="date"');
    expect(html).toContain("取得可能な全期間");
  });

  function renderScreen() {
    const html = renderUi({ nonce: "test-nonce" });
    const opening = html.indexOf('<script nonce="test-nonce">');
    const script = html.slice(html.indexOf(">", opening) + 1, html.lastIndexOf("</script>"));
    const elements = new Map<
      string,
      { textContent: string; hidden: boolean; addEventListener: () => void }
    >();
    const document = {
      getElementById: (id: string) => {
        const element = elements.get(id) ?? {
          textContent: "",
          hidden: false,
          addEventListener: () => {},
        };
        elements.set(id, element);
        return element;
      },
    };
    const screen = new Function("document", "fetch", script + ";return {showProgress,showError};")(
      document,
      () => new Promise(() => {}),
    );
    return { screen, elements };
  }

  test("a login that could not be read is told apart from a passing failure", () => {
    const { screen, elements } = renderScreen();
    const text = () => elements.get("status")?.textContent;
    screen.showError(new Error("login-unavailable"));
    expect(text()).toContain("もう一度QRを生成");
    for (const code of ["login-none", "login-missing", "smbc_credentials_invalid"]) {
      screen.showError(new Error(code));
      expect(text()).toContain("設定の確認が必要");
      expect(text()).not.toContain(code);
    }
  });

  test("approval, service time, partial acquisition and logout are reported independently", () => {
    const { screen, elements } = renderScreen();
    const text = () => elements.get("status")?.textContent;
    screen.showProgress({
      phase: "running",
      completedChunks: 1,
      totalChunks: 2,
      lastErrorCode: "transactions_service_time_unavailable",
    });
    const retryMessage = text();
    screen.showProgress({ phase: "waiting_for_approval" });
    expect(retryMessage).toContain("サービス時間外");
    expect(retryMessage).not.toContain("アプリで承認");
    expect(text()).toContain("アプリ承認待ち");
    expect(text()).not.toContain("サービス時間外");
    screen.showProgress({
      phase: "partial",
      publicationStatus: "persisted",
      completedChunks: 1,
      totalChunks: 2,
      lastErrorCode: "transactions_service_time_unavailable",
      logoutSucceeded: false,
    });
    expect(text()).toContain("一部取得");
    expect(text()).toContain("サービス時間外");
    expect(text()).toContain("サービス時間内に");
    expect(text()).toContain("アプリで承認");
    expect(text()).toContain("ログアウトを確認できませんでした");
    expect(elements.get("publish")?.hidden).toBeTrue();
    screen.showProgress({
      phase: "success",
      publicationStatus: "persisted",
      logoutSucceeded: false,
    });
    expect(text()).toContain("取得完了");
    expect(text()).toContain("ログアウトを確認できませんでした");
    expect(text()).not.toContain("サービス時間外");
    expect(text()).not.toContain("アプリで承認");
    screen.showProgress({ phase: "idle", lastErrorCode: "approval_not_completed_generate_new_qr" });
    expect(text()).toContain("承認を確認できませんでした");
    expect(text()).not.toContain("ログアウト");
  });

  test("temporary service failure makes no service-hours claim and unknown details remain private", () => {
    const { screen, elements } = renderScreen();
    const text = () => elements.get("status")?.textContent;
    screen.showError(new Error("login_response_service_unavailable"));
    expect(text()).toContain("一時的に利用できません");
    expect(text()).not.toContain("サービス時間外");
    screen.showError(new Error("synthetic_provider_detail"));
    expect(text()).not.toContain("synthetic_provider_detail");
    screen.showProgress({
      phase: "failed",
      lastErrorCode: "synthetic_provider_detail",
      publicationErrorCode: "synthetic_storage_detail",
      publicationStatus: "failed",
    });
    expect(text()).toContain("失敗");
    expect(text()).not.toContain("synthetic_provider_detail");
    expect(text()).not.toContain("synthetic_storage_detail");
    expect(text()).toContain("保存済み明細の取り込みを再試行");
    expect(elements.get("publish")?.hidden).toBeFalse();
  });

  test("a saved open-day acquisition explains fresh approval recovery, then clears the warning", () => {
    const { screen, elements } = renderScreen();
    screen.showProgress({
      phase: "success",
      publicationStatus: "persisted",
      coverageStatus: "partial",
      coverageErrorCode: "coverage_day_not_finished",
    });
    expect(elements.get("status")?.textContent).toContain("取得範囲: 未完了");
    expect(elements.get("status")?.textContent).toContain("QRを新しく生成して承認");
    expect(elements.get("status")?.textContent).toContain(
      "共有保存の再試行だけでは取得範囲は完了しません",
    );
    expect(elements.get("publish")?.hidden).toBeTrue();
    screen.showProgress({
      phase: "success",
      publicationStatus: "persisted",
      coverageStatus: "complete",
      coverageErrorCode: null,
    });
    expect(elements.get("status")?.textContent).not.toContain("取得範囲: 未完了");
    expect(elements.get("status")?.textContent).not.toContain("QRを新しく生成して承認");
  });
});
