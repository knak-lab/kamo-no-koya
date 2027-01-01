import { peekIdToken, withIdToken } from "../auth/googleAuth";

const GAS_URL = import.meta.env.VITE_GAS_URL;
const TASKMANIA_GAS_URL = import.meta.env.VITE_TASKMANIA_GAS_URL;

export const isGasReady = () => Boolean(GAS_URL);

// タスクマニアの完了状態(done)を読み取るための読み取り専用フェッチ。
// タスクマニアのGAS Web Appはこのアプリと違い { projects: [...] } を直接返す(okラッパーなし)。
// 認証はどちらのアプリも同じGoogleログイン(IDトークン)。
export async function loadTaskmaniaProjects() {
  // タスクマニアに登録されていない人(お店のアカウントなど)は読めなくて当然なので、
  // 失敗してもログイン画面は出さずに空で返す
  const idToken = peekIdToken();
  if (!TASKMANIA_GAS_URL || !idToken) return { projects: [] };
  try {
    const url = new URL(TASKMANIA_GAS_URL);
    url.searchParams.set("id_token", idToken);
    const res = await fetch(url.toString());
    if (!res.ok) return { projects: [] };
    const data = await res.json();
    if (!data || data.ok === false) return { projects: [] };
    return { projects: data.projects || [] };
  } catch {
    return { projects: [] };
  }
}

async function post(body) {
  if (!GAS_URL) throw new Error("VITE_GAS_URLが設定されていません");
  const json = await withIdToken(async (idToken) => {
    const res = await fetch(GAS_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({ ...body, id_token: idToken }),
    });
    if (!res.ok) throw new Error(`GAS request failed: ${res.status}`);
    return res.json();
  });
  if (!json.ok) throw new Error(json.error || "API error");
  return json;
}

export const gasApi = {
  // GAS Web AppはGETに対して常に全データを返す
  getAll: async () => {
    if (!GAS_URL) throw new Error("VITE_GAS_URLが設定されていません");
    const json = await withIdToken(async (idToken) => {
      const url = new URL(GAS_URL);
      url.searchParams.set("id_token", idToken);
      const res = await fetch(url.toString());
      if (!res.ok) throw new Error(`GAS request failed: ${res.status}`);
      return res.json();
    });
    if (!json.ok) throw new Error(json.error || "API error");
    return json;
  },

  // 編集可能な全シートを一括で全洗い替え保存
  saveAll: (snapshot) => post({ action: "saveAll", ...snapshot }),

  // TODO/サブタスクだけを保存する軽量経路(頻繁に単独で保存されるためsaveAllから分離)
  saveTodos: (snapshot) => post({ action: "saveTodos", ...snapshot }),

  // Square連携フェーズ1: 商品マスター(Square由来)→ 商品マスター_原価管理 への名前・価格の一方向反映
  syncCatalogFromSquare: () => post({ action: "syncCatalogFromSquare" }),

  // レシピ登録前に原価0円で確定してしまった売上行を、現在のレシピで再計算する
  recalcZeroCostSales: () => post({ action: "recalcZeroCostSales" }),

  // Square注文の即時取り込み(売上データ取込ボタン)。取り込み後の原価スタンプまで行う
  syncSalesFromSquare: () => post({ action: "syncSalesFromSquare" }),

  // 商品マスタ(商品名・価格)をBASEへ一方向反映(新規登録 or 更新)
  syncProductsToBase: () => post({ action: "syncProductsToBase" }),

  // BASEの注文を売上_Squareシートへチャネル"BASE"として取り込む
  syncOrdersFromBase: () => post({ action: "syncOrdersFromBase" }),

  // Squareを使わずレジ代わりに直接記録する売上追加。1回の会計ぶん(複数商品)をまとめて送る
  // items: [{ productName, qty, amount }]
  addManualSales: (date, items) => post({ action: "addManualSales", date, items }),

  // todoタブに表示するビジュアル画像(PNG/JPEG data URL)を保存。空文字で削除
  saveTodoVisual: (dataUrl) => post({ action: "saveTodoVisual", dataUrl }),

  // トップ左上・読み込み画面のアプリアイコン(PNG data URL限定)を保存。空文字で削除
  saveAppIcon: (dataUrl) => post({ action: "saveAppIcon", dataUrl }),

  // 事業計画セクションへファイルを1件追加(kind: "thumbnail"|"attachment")。
  // Google Driveへ保存され、ファイルのメタ情報(id/url等)が返る
  addBizPlanFile: (itemId, kind, fileName, mimeType, dataUrl) =>
    post({ action: "addBizPlanFile", itemId, kind, fileName, mimeType, dataUrl }),

  // 事業計画の添付ファイルを1件削除(Drive上のファイルも削除される)
  removeBizPlanFile: (fileId) => post({ action: "removeBizPlanFile", fileId }),

  // 事業計画のセクションを1件削除(配下の添付ファイル・Driveフォルダも削除される)
  removeBizPlanItem: (itemId) => post({ action: "removeBizPlanItem", itemId }),

  // サマリタブ「今月実績」の上に表示する画像を1件追加
  addSummaryImage: (fileName, dataUrl) => post({ action: "addSummaryImage", fileName, dataUrl }),

  // サマリ画像を1件削除
  removeSummaryImage: (imageId) => post({ action: "removeSummaryImage", imageId }),

  // メンバー管理(管理者だけ。gas/Members.gs)。どれも { members: [{ email, name, role, owner }] } を返す
  listMembers: () => post({ action: "listMembers" }),

  // 追加と変更を兼ねる(同じメールがあれば上書き)。role: "admin" | "staff"
  saveMember: ({ email, name, role }) => post({ action: "saveMember", email, name, role }),

  removeMember: (email) => post({ action: "removeMember", email }),
};
