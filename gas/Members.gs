// =============================================================
//  メンバー管理（カモの小屋専用）
//
//  ・オーナー : スクリプトプロパティ ALLOWED_EMAILS の人。常に管理者。アプリからは変更・削除できない（締め出し防止）
//  ・メンバー : スクリプトプロパティ MEMBERS_JSON の人。アプリの設定タブから追加・削除する
//      [{ "email": "...", "name": "...", "role": "admin" | "staff", "addedAt": "..." }]
// =============================================================

const MEMBERS_PROP_ = "MEMBERS_JSON";
const MEMBER_ROLES_ = ["admin", "staff"];
const MEMBERS_MAX_ = 30; // スクリプトプロパティは1件9KBまでのため

function ownerEmails_() {
  return String(PropertiesService.getScriptProperties().getProperty("ALLOWED_EMAILS") || "")
    .split(/[,、\s]+/)
    .map(function (s) { return s.trim().toLowerCase(); })
    .filter(Boolean);
}

// 壊れたJSONのときは例外にせず空を返す（オーナーだけが入れる状態になる＝安全側）
function readMembers_() {
  try {
    const list = JSON.parse(PropertiesService.getScriptProperties().getProperty(MEMBERS_PROP_) || "[]");
    return Array.isArray(list)
      ? list.filter(function (m) { return m && m.email && MEMBER_ROLES_.indexOf(m.role) >= 0; })
      : [];
  } catch (e) {
    console.error("[members] MEMBERS_JSON を読めません: " + e);
    return [];
  }
}

function writeMembers_(list) {
  PropertiesService.getScriptProperties().setProperty(MEMBERS_PROP_, JSON.stringify(list));
}

// Auth.gs の allowedEmails_ から呼ばれる
function memberEmails_() {
  return readMembers_().map(function (m) { return m.email; });
}

// 毎回プロパティから判定する（権限変更・削除が次の通信から効くように、キャッシュしない）
function roleOf_(email) {
  if (ownerEmails_().indexOf(email) >= 0) return "admin";
  const hit = readMembers_().filter(function (m) { return m.email === email; })[0];
  return hit ? hit.role : null;
}

function listMembers_() {
  const owners = ownerEmails_();
  return {
    members: owners
      .map(function (e) { return { email: e, name: "", role: "admin", owner: true }; })
      .concat(readMembers_()
        .filter(function (m) { return owners.indexOf(m.email) < 0; })
        .map(function (m) { return { email: m.email, name: m.name || "", role: m.role, owner: false }; })),
  };
}

// 追加と変更を兼ねる（同じメールがあれば上書き）
function saveMember_(email, name, role) {
  const e = String(email || "").trim().toLowerCase();
  if (e.length > 100 || !/^[^\s@,、]+@[^\s@,、]+\.[^\s@,、]+$/.test(e)) throw new Error("メールアドレスの形が正しくありません");
  if (MEMBER_ROLES_.indexOf(role) < 0) throw new Error("権限の指定が正しくありません");
  if (ownerEmails_().indexOf(e) >= 0) throw new Error("オーナーはアプリから変更できません");
  const list = readMembers_();
  const hit = list.filter(function (m) { return m.email === e; })[0];
  const label = String(name || "").trim().slice(0, 30);
  if (hit) {
    hit.name = label;
    hit.role = role;
  } else {
    if (list.length >= MEMBERS_MAX_) throw new Error("登録できるのは" + MEMBERS_MAX_ + "人までです");
    list.push({ email: e, name: label, role: role, addedAt: new Date().toISOString() });
  }
  writeMembers_(list);
  return listMembers_();
}

function removeMember_(email, requesterEmail) {
  const e = String(email || "").trim().toLowerCase();
  if (ownerEmails_().indexOf(e) >= 0) throw new Error("オーナーはアプリから削除できません");
  if (e === requesterEmail) throw new Error("自分自身は削除できません");
  writeMembers_(readMembers_().filter(function (m) { return m.email !== e; }));
  return listMembers_();
}

// スタッフに渡すデータ。売上・原価・経費・事業計画などは入れない（画面で隠すだけでなく、送らない）
function getStaffData_() {
  return {
    todos: getTodos_(),
    subtasks: getSubtasks_(),
    products: getProducts_().map(function (p) {
      return { id: p.id, name: p.name, price: p.price, kind: p.kind, active: p.active, category: p.category };
    }),
    productCategories: getProductCategories_(),
    settings: { onlineShopUrl: getSettings_().onlineShopUrl },
    todoVisual: getTodoVisual_(),
    appIcon: getAppIcon_(),
  };
}
