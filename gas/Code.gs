// =============================================================
//  カモの小屋 収益分析アプリ — GAS Web App エントリポイント
//
//  API: doGet/doPost の2エンドポイントのみ。
//    GET ?code=... (state付き)  → BASE OAuth認可コールバック(base-sync.gs参照。
//        BASE側からのリダイレクトのためtoken認証は通さない)
//    GET ?action=debugHeaders → 実データ9シートの生ヘッダー行を返す(読み取り専用。
//        シートの作成・変更は一切行わない)
//    GET ?action=komechalleExport&since=YYYY-MM-DD → 米チャレ！向けの商品と売上(読み取り専用。
//        Komechalle.gs参照)
//    GET (それ以外)            → getAll_() の内容に me: { email, role } を足して返す
//        (スタッフには getStaffData_() だけを返す。Members.gs参照)
//    POST → body.action で分岐 ("saveAll" / "saveTodos" / "syncCatalogFromSquare" /
//        "recalcZeroCostSales" / "syncSalesFromSquare" / "syncProductsToBase" / "syncOrdersFromBase" /
//        "addManualSales" / "saveTodoVisual" / "saveAppIcon" /
//        "addBizPlanFile" / "removeBizPlanFile" / "removeBizPlanItem" /
//        "addSummaryImage" / "removeSummaryImage" /
//        "listMembers" / "saveMember" / "removeMember")
//
//  権限(Members.gs):
//    ・admin   : オーナー(ALLOWED_EMAILS)と、設定タブで管理者として登録した人。全機能
//    ・staff   : 設定タブでスタッフとして登録した人。GETは getStaffData_() のみ、
//                POSTは STAFF_POST_ACTIONS_ に並べた action だけ(それ以外はすべて拒否)
//    ・service : SERVICE_TOKEN で来た他のGAS。メンバー管理(listMembers等)は不可
//    拒否のエラー文は "Forbidden: ..." にする("Unauthorized" で始めるとフロントが
//    ログイン切れとみなしてログイン画面に戻してしまうため)
//    saveAll は全シートの洗い替えなので、body.loadedRole が "admin" でないと拒否する
//    (スタッフとして読み込んだ端末から送られると、マスタや経費が空で上書きされるため)
//
//  CORSはブラウザのプリフライト(OPTIONS)を回避するため、フロント側の
//  fetchはContent-Type: text/plain;charset=utf-8 でJSON文字列を送る。
//  (Content-Typeをapplication/jsonにするとプリフライトが走りGASでは失敗する)
//
//  認証(Auth.gs):
//    ・ブラウザから: GoogleログインのIDトークン(id_token)。許可メールのみ通す
//    ・他のGASから(米チャレの収支取り込み等): スクリプトプロパティ SERVICE_TOKEN と
//      一致する token。32文字以上のときだけ有効。フロントのJSには絶対に入れないこと
//    どちらも無ければ拒否する(以前の「API_TOKEN未設定なら誰でも可」は廃止)
// =============================================================

function isServiceToken_(token) {
  const expected = PropertiesService.getScriptProperties().getProperty("SERVICE_TOKEN");
  if (!expected || expected.length < 32) return false;
  return typeof token === "string" && token === expected;
}

const STAFF_POST_ACTIONS_ = ["saveTodos", "addManualSales"];

// 認証できたら { email, role }、だめなら null。role: admin / staff / service（米チャレ等のGAS）
function authenticate_(params) {
  if (!params) return null;
  const email = verifyIdToken_(params.id_token);
  if (email) {
    const role = roleOf_(email);
    if (role) return { email: email, role: role };
  }
  if (isServiceToken_(params.token)) return { email: "", role: "service" };
  return null;
}

function forbidden_(message) {
  return err_("Forbidden: " + (message || "権限がありません"));
}

function doGet(e) {
  // BASEのOAuth認可リダイレクトはこのURLへcode付きで返ってくる(ログイン認証は通さない。
  // 認可コードそのものと、後続のclient_secretでのトークン交換・stateチェックが
  // このリクエストの正当性の担保になる。詳細はbase-sync.gs参照)
  if (e.parameter.code) return handleBaseOAuthCallback_(e);
  const auth = authenticate_(e.parameter);
  if (!auth) return err_("Unauthorized: " + authFailReason_());
  const me = { email: auth.email, role: auth.role };
  try {
    // スタッフには売上・原価・経費・事業計画などを送らない(画面で隠すだけにしない)
    if (auth.role === "staff") {
      if (e.parameter.action) return forbidden_();
      return ok_(Object.assign(getStaffData_(), { me: me }));
    }
    if (e.parameter.action === "debugHeaders") {
      return ok_({ headers: debugGetRawHeaders_() });
    }
    if (e.parameter.action === "komechalleExport") {
      return ok_(komechalleExport_(e.parameter.since));
    }
    return ok_(Object.assign(getAll_(), { me: me }));
  } catch (ex) {
    return err_(String(ex));
  }
}

// 書き込み系アクションはスプレッドシート全体で1件ずつ直列化する(同時書き込みによる
// 競合・GAS側の詰まりを防ぐため)。ロックが取れない場合は待たずにエラーを返す
// (待たせ続けて同時実行数を圧迫し続けるより、クライアント側の再試行に委ねる)。
function doPost(e) {
  const lock = LockService.getScriptLock();
  try {
    if (!lock.tryLock(20000)) {
      return err_("サーバーが混み合っています。しばらくしてからもう一度お試しください。");
    }
  } catch (ex) {
    return err_(String(ex));
  }
  try {
    const body = JSON.parse(e.postData.contents);
    const auth = authenticate_(body);
    if (!auth) return err_("Unauthorized: " + authFailReason_());
    // スタッフは許可した action だけ(許可する側を並べる方式。action が増えても自動で拒否になる)
    if (auth.role === "staff" && STAFF_POST_ACTIONS_.indexOf(body.action) < 0) return forbidden_();
    switch (body.action) {
      case "saveAll":
        // 全シートの洗い替えのため、管理者として読み込んだ画面からの送信だけ通す
        // (スタッフとして開いたまま管理者に変わった端末や、古い画面からの送信を防ぐ)
        if (auth.role === "staff") return forbidden_();
        if (body.loadedRole !== "admin") return forbidden_("アプリを開き直してください");
        return ok_(saveAll_(body));
      case "saveTodos":
        return ok_(saveTodosAndSubtasks_(body));
      case "syncCatalogFromSquare":
        return ok_(syncCatalogFromSquareById()); // 旧: syncCatalogFromSquare() 名前マッチ版。CatalogReconcile_20260906.gs の squareCatalogId 突合版に置換
      case "recalcZeroCostSales":
        return ok_(recalcZeroCostSales());
      case "syncSalesFromSquare":
        return ok_(syncSalesFromSquare());
      case "addManualSales": {
        const result = addManualSales_(body.date, body.items);
        if (auth.role === "staff") delete result.squareSyncLog;
        return ok_(result);
      }
      case "syncProductsToBase":
        return ok_(syncProductsToBase());
      case "syncOrdersFromBase":
        return ok_(syncOrdersFromBase());
      case "saveTodoVisual":
        return ok_(saveTodoVisual_(body.dataUrl));
      case "saveAppIcon":
        return ok_(saveAppIcon_(body.dataUrl));
      case "addBizPlanFile":
        return ok_(addBizPlanFile_(body.itemId, body.kind, body.fileName, body.mimeType, body.dataUrl));
      case "removeBizPlanFile":
        return ok_(removeBizPlanFile_(body.fileId));
      case "removeBizPlanItem":
        return ok_(removeBizPlanItem_(body.itemId));
      case "addSummaryImage":
        return ok_(addSummaryImage_(body.fileName, body.dataUrl));
      case "removeSummaryImage":
        return ok_(removeSummaryImage_(body.imageId));
      // メンバー管理は管理者だけ(service も不可)
      case "listMembers":
        if (auth.role !== "admin") return forbidden_();
        return ok_(listMembers_());
      case "saveMember":
        if (auth.role !== "admin") return forbidden_();
        return ok_(saveMember_(body.email, body.name, body.role));
      case "removeMember":
        if (auth.role !== "admin") return forbidden_();
        return ok_(removeMember_(body.email, auth.email));
      default:
        return err_("Unknown action: " + body.action);
    }
  } catch (ex) {
    return err_(String(ex));
  } finally {
    lock.releaseLock();
  }
}

function ok_(data) {
  return ContentService.createTextOutput(JSON.stringify(Object.assign({ ok: true }, data))).setMimeType(ContentService.MimeType.JSON);
}

function err_(message) {
  return ContentService.createTextOutput(JSON.stringify({ ok: false, error: message })).setMimeType(ContentService.MimeType.JSON);
}