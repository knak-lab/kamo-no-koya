import { useEffect, useState } from "react";
import { Trash2, Loader2, Plus, Copy, Check } from "lucide-react";
import { gasApi } from "../api/gas";

// 設定タブの「メンバー」カード(管理者だけに表示される)。
// 名簿はサーバー(GASのスクリプトプロパティ MEMBERS_JSON)にだけ置き、端末には保存しない。
// オーナー(スクリプトプロパティ ALLOWED_EMAILS の人)はアプリから変更・削除できない(締め出し防止)。
const APP_URL = "https://knak-lab.github.io/kamo-no-koya/";
const ROLE_LABEL = { admin: "管理者", staff: "スタッフ" };
const inviteText = (email) =>
  `カモの小屋アプリを使えるようにしました。${email} のGoogleアカウントでログインしてください。 ${APP_URL}`;

export default function MembersCard() {
  const [members, setMembers] = useState([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [form, setForm] = useState({ email: "", name: "", role: "staff" });
  const [addedEmail, setAddedEmail] = useState(""); // 直前に追加した人(案内文のコピー用)
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    let cancelled = false;
    gasApi
      .listMembers()
      .then((res) => {
        if (!cancelled) setMembers(res.members || []);
      })
      .catch((e) => {
        if (!cancelled) setError(String(e?.message || e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, []);

  // サーバーの操作を1件ずつ行い、返ってきた最新の名簿で置き換える。エラー文はそのまま表示する
  const run = async (fn) => {
    setBusy(true);
    setError("");
    try {
      const res = await fn();
      setMembers(res.members || []);
      return true;
    } catch (e) {
      setError(String(e?.message || e));
      return false;
    } finally {
      setBusy(false);
    }
  };

  const handleAdd = async () => {
    const email = form.email.trim().toLowerCase();
    if (!email) return;
    const ok = await run(() => gasApi.saveMember({ email, name: form.name.trim(), role: form.role }));
    if (ok) {
      setAddedEmail(email);
      setCopied(false);
      setForm({ email: "", name: "", role: "staff" });
    }
  };

  const handleRoleChange = (m, role) => {
    if (role === m.role) return;
    const who = m.name ? `${m.name}(${m.email})` : m.email;
    if (!window.confirm(`${who} の権限を「${ROLE_LABEL[role]}」に変更しますか？\n本人がアプリを開き直すと反映されます。`)) return;
    run(() => gasApi.saveMember({ email: m.email, name: m.name, role }));
  };

  const handleRemove = (m) => {
    const who = m.name ? `${m.name}(${m.email})` : m.email;
    if (!window.confirm(`${who} を削除しますか？\nこの人は次の通信からアプリを使えなくなります。`)) return;
    run(() => gasApi.removeMember(m.email));
  };

  const copyInvite = async () => {
    try {
      await navigator.clipboard.writeText(inviteText(addedEmail));
      setCopied(true);
    } catch {
      setError("コピーできませんでした。下の案内文を手で選んでコピーしてください。");
    }
  };

  const inputClass =
    "border border-stone-300 rounded-lg px-2.5 py-1.5 bg-white text-sm focus:outline-none focus:ring-2 focus:ring-amber-500/25 focus:border-amber-400 transition-shadow";

  return (
    <div className="border border-stone-200/80 rounded-xl p-4">
      <h3 className="font-medium text-sm text-stone-800 mb-1">メンバー</h3>
      <p className="text-xs text-stone-500 mb-1">
        アプリを使える人の一覧です。メールアドレスを登録すると、そのGoogleアカウントでログインできるようになります。
      </p>
      <ul className="text-xs text-stone-500 mb-3 list-disc pl-4">
        <li>スタッフ：todo とレジ入力だけ</li>
        <li>管理者：売上・原価を含むすべて</li>
      </ul>

      {error && <p className="text-xs text-red-600 bg-red-50 border border-red-100 rounded-lg px-2.5 py-1.5 mb-3">{error}</p>}

      {loading ? (
        <p className="flex items-center gap-1.5 text-xs text-stone-400 mb-3">
          <Loader2 size={13} className="animate-spin" /> 読み込み中…
        </p>
      ) : members.length > 0 ? (
        <ul className="space-y-1 mb-3">
          {members.map((m) => (
            <li key={m.email} className="flex items-center gap-2 border border-stone-200/80 rounded-lg px-2.5 py-1.5 text-sm">
              <div className="flex-1 min-w-0">
                {m.name && <div className="truncate">{m.name}</div>}
                <div className={`truncate ${m.name ? "text-xs text-stone-500" : ""}`}>{m.email}</div>
              </div>
              {m.owner ? (
                <span className="text-xs text-amber-800 bg-amber-50 rounded-md px-2 py-0.5 shrink-0">オーナー</span>
              ) : (
                <>
                  <select
                    value={m.role}
                    disabled={busy}
                    onChange={(e) => handleRoleChange(m, e.target.value)}
                    className="border border-stone-300 rounded-md px-1.5 py-0.5 bg-white text-xs shrink-0"
                  >
                    <option value="staff">スタッフ</option>
                    <option value="admin">管理者</option>
                  </select>
                  <button onClick={() => handleRemove(m)} disabled={busy} title="削除" className="shrink-0 disabled:opacity-50">
                    <Trash2 size={13} className="text-stone-400 hover:text-red-500 hover:bg-red-50 rounded-md p-0.5 -m-0.5 transition-colors" style={{ boxSizing: "content-box" }} />
                  </button>
                </>
              )}
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-xs text-stone-400 mb-3">メンバーがいません。</p>
      )}

      <div className="flex flex-wrap gap-2">
        <input
          type="email"
          value={form.email}
          onChange={(e) => setForm((f) => ({ ...f, email: e.target.value }))}
          placeholder="メールアドレス"
          className={`flex-1 min-w-[180px] ${inputClass}`}
        />
        <input
          value={form.name}
          onChange={(e) => setForm((f) => ({ ...f, name: e.target.value }))}
          placeholder="名前(任意)"
          maxLength={30}
          className={`w-32 ${inputClass}`}
        />
        <select value={form.role} onChange={(e) => setForm((f) => ({ ...f, role: e.target.value }))} className={inputClass}>
          <option value="staff">スタッフ</option>
          <option value="admin">管理者</option>
        </select>
        <button
          onClick={handleAdd}
          disabled={busy || loading || !form.email.trim()}
          className="flex items-center gap-1 bg-amber-700 text-white rounded-lg px-3.5 py-1.5 text-sm shadow-sm shadow-amber-900/20 hover:bg-amber-800 hover:shadow disabled:opacity-50 disabled:shadow-none transition-all shrink-0"
        >
          {busy ? <Loader2 size={14} className="animate-spin" /> : <Plus size={14} />} 追加
        </button>
      </div>

      {addedEmail && (
        <div className="mt-3 border border-amber-200 bg-amber-50/60 rounded-lg p-2.5 text-xs text-stone-700">
          <p className="mb-2 select-all break-all">{inviteText(addedEmail)}</p>
          <button
            onClick={copyInvite}
            className="flex items-center gap-1 border border-amber-300 bg-white text-amber-800 rounded-lg px-2.5 py-1 hover:bg-amber-50 transition-colors"
          >
            {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? "コピーしました" : "案内文をコピー"}
          </button>
        </div>
      )}
    </div>
  );
}
