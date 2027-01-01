import { useState, useMemo, useEffect, useRef } from "react";
import { Menu } from "lucide-react";
import { gasApi, isGasReady, loadTaskmaniaProjects } from "./api/gas";
import {
  uid,
  RAW,
  PACK,
  RAW_MATERIAL_ITEM,
  FIXED_EXPENSE_ITEMS,
  TODO_CATEGORIES,
  STAFF_OPTIONS,
  tabsForRole,
} from "./lib/constants";
import {
  computeProductCosts,
  computeAllDates,
  computeSettingDates,
  computeDailyRows,
  computeAllYearMonths,
  computeMonthlyRows,
  computeMonthlyByChannel,
  computeMonthlyChartData,
  computeDailyChartData,
  computeCustomerChartData,
  computeProductSalesRanking,
  computeDataGaps,
  getRecipe,
  getBreakdown,
} from "./lib/calc";
import Sidebar from "./components/Sidebar";
import InputTab from "./components/InputTab";
import CalendarTab from "./components/CalendarTab";
import SummaryTab from "./components/SummaryTab";
import TodoTab from "./components/TodoTab";
import MasterTab from "./components/MasterTab";
import SettingsTab from "./components/SettingsTab";
import BizPlanTab from "./components/BizPlanTab";
import RegisterCard from "./components/RegisterCard";
import { vaultGet, vaultSet, vaultRemove } from "./auth/vault";
import { DATA_CACHE_KEY } from "./auth/appConfig";
import { subscribeAuth } from "./auth/googleAuth";

const todayStr = () => new Date().toISOString().slice(0, 10);
const APP_ICON_CACHE_KEY = "kamo-app-icon";
// 起動時の読み込み待ちを短くするため、getAll()で取れる全データを丸ごと端末にキャッシュしておく。
// 次回起動時はこれを即描画してから、裏で最新を取りに行く。
// 置き場所は端末の金庫（指紋・顔認証で開く暗号化保存）。金庫が開くまでアプリ本体は表示されないので同期で読める
function readCachedData_() {
  try {
    return vaultGet(DATA_CACHE_KEY);
  } catch {
    return null;
  }
}
function writeCachedData_(data) {
  try {
    vaultSet(DATA_CACHE_KEY, data);
  } catch {
    // 鍵がかかっているなど。キャッシュ無しで動作を続ける。
  }
}
// 名簿から外された(サーバーが not_allowed を返した)ら、端末に残っているデータのキャッシュを消す。
// 共通部品の googleAuth.js は触らず、ここで購読する(App が画面に出ていない間も効くようモジュールの直下で行う)
subscribeAuth((auth) => {
  if (auth.error !== "not_allowed") return;
  try {
    vaultRemove(DATA_CACHE_KEY);
  } catch {
    // 金庫が使えない環境。消すものもない
  }
});

// 読み込み中画面で、画面上をランダムに歩き回るカモ(絵文字)
// タスクマニア(家族タブの「カモの小屋」PJ)側で完了操作されたサブタスクの状態を、
// このアプリのTODOサブタスクへ反映する。タイムスタンプが新しい方が勝つ双方向同期の
// カモ側担当分。「進行中」への巻き戻しはできず、完了↔未着手の2値でのみ反映される。
function mergeTaskmaniaCompletion(subtasks, taskmaniaProjects) {
  const doneBySourceId = {};
  (taskmaniaProjects || []).forEach((p) => {
    (p.tasks || []).forEach((t) => {
      (t.subtasks || []).forEach((s) => {
        if (s.sourceSubtaskId) doneBySourceId[s.sourceSubtaskId] = { done: !!s.done, doneUpdatedAt: s.doneUpdatedAt || 0 };
      });
    });
  });
  if (Object.keys(doneBySourceId).length === 0) return subtasks;

  let changed = false;
  const next = subtasks.map((s) => {
    const match = doneBySourceId[s.id];
    if (!match) return s;
    if (match.doneUpdatedAt <= (s.statusUpdatedAt || 0)) return s;
    const wantStatus = match.done ? "完了" : "未着手";
    if (s.status === wantStatus) return s;
    changed = true;
    return { ...s, status: wantStatus, statusUpdatedAt: match.doneUpdatedAt };
  });
  return changed ? next : subtasks;
}

function WanderingDuck() {
  const [pos, setPos] = useState({ x: 50, y: 50 });
  const [facingLeft, setFacingLeft] = useState(false);

  useEffect(() => {
    const wander = () => {
      setPos((prev) => {
        const nextX = 8 + Math.random() * 84;
        const nextY = 12 + Math.random() * 76;
        setFacingLeft(nextX < prev.x);
        return { x: nextX, y: nextY };
      });
    };
    wander();
    const timer = setInterval(wander, 2200);
    return () => clearInterval(timer);
  }, []);

  return (
    <div
      className="fixed text-4xl pointer-events-none transition-[left,top] duration-[2000ms] ease-in-out"
      style={{ left: `${pos.x}%`, top: `${pos.y}%`, transform: `translate(-50%, -50%) scaleX(${facingLeft ? -1 : 1})` }}
    >
      🦆
    </div>
  );
}

// 自動保存の共通ロジック(デバウンス + 保存中の多重発火防止)。
// snapshotRefは常に最新のデータを保持するref(保存関数は毎回この時点の最新値を送る)。
// 保存中に次の変更が来た場合は待ち行列を作らず「保存完了後にもう一度だけ」保存する
// (連投すると同じスプレッドシートへの書き込みが重なりGAS側が詰まるため)。
// enabled が false の間は保存しない(saveAll は管理者として読み込んだときだけ動かす。
// スタッフの端末は商品原価などを持っていないため、saveAll が通るとマスタや経費が消える)。
function useAutosave(hasLoadedRef, snapshotRef, saveFn, setSaveState, deps, enabled = true) {
  const savingRef = useRef(false);
  const pendingRef = useRef(false);
  const timerRef = useRef(null);
  const initializedRef = useRef(false);
  const enabledRef = useRef(enabled);
  enabledRef.current = enabled;

  async function runSave() {
    if (!enabledRef.current) return;
    if (savingRef.current) {
      pendingRef.current = true;
      return;
    }
    savingRef.current = true;
    try {
      await saveFn(snapshotRef.current);
      setSaveState("saved");
      setTimeout(() => setSaveState((s) => (s === "saved" ? "idle" : s)), 2000);
    } catch {
      setSaveState("error");
    } finally {
      savingRef.current = false;
      if (pendingRef.current) {
        pendingRef.current = false;
        runSave();
      }
    }
  }

  useEffect(() => {
    if (!hasLoadedRef.current) return;
    // 無効の間は initializedRef を立てる前に抜ける(有効になった直後の1回目を、従来どおり
    // 「読み込んだデータを送り返すだけの保存」としてスキップさせるため)
    if (!enabled) return;
    // 読み込み完了の瞬間(未ロード→ロード済みへの遷移)は、読み込んだデータを
    // そのまま送り返すだけの無駄な保存になるためスキップする。
    if (!initializedRef.current) {
      initializedRef.current = true;
      return;
    }
    setSaveState("saving");
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(runSave, 800);
    return () => clearTimeout(timerRef.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, deps);
}

export default function App() {
  const [tab, setTab] = useState("management");
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const [inputSubTab, setInputSubTab] = useState("intake");
  const [masterSubTab, setMasterSubTab] = useState("products");

  // ========== ロード・保存状態 ==========
  const [loading, setLoading] = useState(true);
  // trueになるまでは、表示しているデータがキャッシュ由来(=サーバーの最新と限らない)である
  // ことを示す。この間は編集を無効化し、キャッシュを基にした保存で他端末の変更を
  // 意図せず上書きしてしまうのを防ぐ。
  const [dataFresh, setDataFresh] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [saveState, setSaveState] = useState("idle"); // idle|saving|saved|error
  const hasLoadedRef = useRef(false);
  // サーバーが返した自分の権限("admin"|"staff")。読み込むまでは null(=管理者の機能は出さない・saveAllしない)
  const [role, setRole] = useState(null);
  const isAdmin = role === "admin";

  // ========== 材料・包材マスタ ==========
  const [materials, setMaterials] = useState([]);
  const [materialForm, setMaterialForm] = useState({ name: "", category: RAW, unit: "g", unitPrice: "" });
  const [materialListOpen, setMaterialListOpen] = useState(false);

  // ========== 商品マスター(単品・セット)+ レシピ ==========
  const [products, setProducts] = useState([]);
  const [recipes, setRecipes] = useState({});
  // 商品カテゴリ一覧(設定タブから編集。表示順=配列順)
  const [productCategories, setProductCategories] = useState([]);
  const [productListOpen, setProductListOpen] = useState(false);
  const [productQuery, setProductQuery] = useState("");
  const [comboOpen, setComboOpen] = useState(false);
  const [editingRatio, setEditingRatio] = useState(false);
  const [costRatioDraft, setCostRatioDraft] = useState("");
  const [kindMode, setKindMode] = useState("single"); // 検索・新規登録の対象("single"|"set")
  // ヌケモレチェック「商品マスタで包材費が0円」で、個別に「不要」扱いにした商品idの一覧
  const [packagingExemptions, setPackagingExemptions] = useState([]);
  const [aliasListOpen, setAliasListOpen] = useState(false);
  const [saleOverrideListOpen, setSaleOverrideListOpen] = useState(false);
  const [packagingExemptListOpen, setPackagingExemptListOpen] = useState(false);

  // 商品マスタの編集ドラフト: 検索/新規登録→編集画面表示→「保存」で初めてproducts/recipes/setBreakdownsに反映される
  const [productDraft, setProductDraft] = useState(null);
  const [productDraftSnapshot, setProductDraftSnapshot] = useState(null);
  const [pendingProductSwitch, setPendingProductSwitch] = useState(null);

  // セット商品の内訳(構成商品 or 梱包・資材の行の可変長リスト)
  const [setBreakdowns, setSetBreakdowns] = useState({}); // { [productId]: [{id, kind:'component'|'material', refId, qty}] }

  // ========== 販売形態・委託先マスタ ==========
  const [rebateClients, setRebateClients] = useState([]);
  const [rebateForm, setRebateForm] = useState({ name: "", rate: "", memo: "" });
  const [rebateListOpen, setRebateListOpen] = useState(false);
  const [salesChannels, setSalesChannels] = useState([]); // 読み取り専用(GASでseedされる)

  // ========== 売上(Square由来・読み取り専用)・経費 ==========
  const [sales, setSales] = useState([]);
  // 売上の商品名(rawName)が商品マスタと一致しない場合に、既存商品へ統合するためのマッピング
  const [productAliases, setProductAliases] = useState({}); // { [rawName]: productId }
  // 売上明細1行(saleId)単位で商品・数量を個別に上書きするマッピング(同名でも日によって実商品が違う場合用)
  const [saleOverrides, setSaleOverrides] = useState({}); // { [saleId]: { productId, qty } }
  const [expenses, setExpenses] = useState([]);
  const [dailyMeta, setDailyMeta] = useState({}); // { [date]: { channelId, clientId } }
  const [mgmtBudgets, setMgmtBudgets] = useState({});

  // サマリタブのフィルタ(予実: 月次/日次共通)
  const [summaryPeriod, setSummaryPeriod] = useState("month"); // 'month'|'day'
  const [summaryMetric, setSummaryMetric] = useState("sales"); // 'sales'|'profit'
  const [summaryChannel, setSummaryChannel] = useState("all");
  const [summaryYearMonth, setSummaryYearMonth] = useState("all"); // 日次選択時のみ使用。'all'|'YYYY-MM'
  // サマリタブのフィルタ(客数と客単価)
  const [customerPeriod, setCustomerPeriod] = useState("month"); // 'month'|'day'
  const [customerChannel, setCustomerChannel] = useState("all");
  const [customerYearMonth, setCustomerYearMonth] = useState("all"); // 日次選択時のみ使用。'all'|'YYYY-MM'
  const [targetForm, setTargetForm] = useState({ month: "", salesBudget: "", costRatio: "", profitBudget: "" });
  const [targetListOpen, setTargetListOpen] = useState(false);
  const [editingTargetMonth, setEditingTargetMonth] = useState(null);
  const [finBudgets, setFinBudgets] = useState({});

  // 売上入力フォームは廃止(Squareが正のデータのため、ここでは追加しない)
  // memoは経費シート既存の「メモ」列(既存データとの互換のため素通し保存されるだけの列)を
  // 購入先の入力欄として使う(新規に列を増やさずに済む)
  const [expenseForm, setExpenseForm] = useState({ date: todayStr(), item: RAW_MATERIAL_ITEM, amount: "", hours: "", memo: "" });

  // 経費マスタ(時間単価。店舗利用料2パターン・人件費が初期値だが、項目名は動的に追加できる)
  const [expenseRates, setExpenseRates] = useState({
    "店舗利用料(製造・販売)": 1500,
    "店舗利用料(製造)": 1200,
    人件費: 1100,
  });
  const [expenseRateForm, setExpenseRateForm] = useState({ name: "", rate: "" });
  const [expenseRateListOpen, setExpenseRateListOpen] = useState(false);

  // Square連携: 商品マスタの正がどちらか(true=Square→アプリ, false=アプリ→Square)
  const [squareSyncFromSquare, setSquareSyncFromSquare] = useState(true);
  const [squareSyncConfirmOpen, setSquareSyncConfirmOpen] = useState(false);
  const [squareSyncLog, setSquareSyncLog] = useState([]);
  const [squareSyncing, setSquareSyncing] = useState(false);
  const [recalcZeroCostRunning, setRecalcZeroCostRunning] = useState(false);
  const [recalcZeroCostResult, setRecalcZeroCostResult] = useState(null);
  const [salesSyncing, setSalesSyncing] = useState(false);
  const [baseSyncing, setBaseSyncing] = useState(false);
  const [baseOrdersSyncing, setBaseOrdersSyncing] = useState(false);

  // ========== TODO・サブタスク ==========
  const [todos, setTodos] = useState([]);
  const [todoForm, setTodoForm] = useState({ category: TODO_CATEGORIES[0], task: "", deadline: "", status: "未着手", assignee: STAFF_OPTIONS[0] });
  const [subtasks, setSubtasks] = useState([]);
  const [subtaskForms, setSubtaskForms] = useState({});
  const [expandedTaskId, setExpandedTaskId] = useState(null);
  const [showSnoozed, setShowSnoozed] = useState(false); // ちょっとあと表示切り替え(デフォルト非表示)
  const [showCompletedTodos, setShowCompletedTodos] = useState(false); // 完了済み表示切り替え(デフォルト非表示)

  // ========== カレンダー(出店計画・イベント予定) ==========
  const [calendarEvents, setCalendarEvents] = useState([]); // [{id, date, title, memo}]

  // ========== 事業計画(タイトルごとにセクション分けした開閉式カード) ==========
  const [bizPlanItems, setBizPlanItems] = useState([]); // [{id, title, url, memo}]
  // 添付ファイル(サムネイル・ドキュメント・写真)。saveAllの全洗い替えとは別に、
  // Drive連携の専用アクション(addBizPlanFile/removeBizPlanFile)で個別に増減する
  const [bizPlanFiles, setBizPlanFiles] = useState([]); // [{id, itemId, kind, name, mimeType, url, uploadedAt}]

  // ========== サマリタブ「今月実績」上の自動切り替え画像(設定タブから登録) ==========
  const [summaryImages, setSummaryImages] = useState([]); // [{id, name, url, uploadedAt}]

  // ========== 設定(管理者向け。todoタブのビジュアル画像・アプリアイコンなど) ==========
  const [todoVisual, setTodoVisual] = useState(""); // PNG/JPEG data URL または空文字
  const [todoVisualSaving, setTodoVisualSaving] = useState(false);
  // アプリアイコンは読み込み中画面でも使うため、直前に取得できた値をlocalStorageに
  // キャッシュしておき、次回起動時はGASからの応答を待たずに初期表示できるようにする
  const [appIcon, setAppIcon] = useState(() => {
    try {
      return localStorage.getItem(APP_ICON_CACHE_KEY) || "";
    } catch {
      return "";
    }
  });
  const [appIconSaving, setAppIconSaving] = useState(false);
  const cacheAppIcon = (icon) => {
    try {
      if (icon) localStorage.setItem(APP_ICON_CACHE_KEY, icon);
      else localStorage.removeItem(APP_ICON_CACHE_KEY);
    } catch {
      // localStorageが使えない環境でもアプリ自体は問題なく動作させる
    }
  };
  // サイドバーの「オンラインショップ」リンク先URL。squareSyncFromSquareと同じく
  // 設定シートの一部として他の設定と一括autosaveされる(専用の保存アクションは持たない)
  const [onlineShopUrl, setOnlineShopUrl] = useState("");

  // getAll()のレスポンス(またはキャッシュ)を各stateへ反映する共通処理
  const applyLoadedData = (data) => {
    setRole(data.me?.role || null);
    setMaterials(data.materials || []);
    setCalendarEvents(data.calendarEvents || []);
    setBizPlanItems(data.bizPlanItems || []);
    setBizPlanFiles(data.bizPlanFiles || []);
    setSummaryImages(data.summaryImages || []);
    setProducts(data.products || []);
    setProductCategories(data.productCategories || []);
    setProductAliases(data.productAliases || {});
    setSaleOverrides(data.saleOverrides || {});
    setPackagingExemptions(data.packagingExemptions || []);
    setRecipes(data.recipes || {});
    setSetBreakdowns(data.setBreakdowns || {});
    setRebateClients(data.rebateClients || []);
    setSalesChannels(data.salesChannels || []);
    setExpenseRates((prev) => ({ ...prev, ...(data.expenseRates || {}) }));
    setExpenses(data.expenses || []);
    setDailyMeta(data.dailyMeta || {});
    setMgmtBudgets(data.mgmtBudgets || {});
    setFinBudgets(data.finBudgets || {});
    setTodos(data.todos || []);
    setSubtasks(data.subtasks || []);
    setSquareSyncFromSquare(data.settings?.squareSyncFromSquare ?? true);
    setOnlineShopUrl(data.settings?.onlineShopUrl || "");
    setTodoVisual(data.todoVisual || "");
    setAppIcon(data.appIcon || "");
    cacheAppIcon(data.appIcon || "");
    setSales(data.sales || []);
    setSquareSyncLog(data.squareSyncLog || []);
  };

  // ========== 初回ロード ==========
  useEffect(() => {
    let cancelled = false;
    async function load() {
      if (!isGasReady()) {
        setLoadError("VITE_GAS_URLが設定されていません(.env.localを確認してください)");
        setLoading(false);
        return;
      }
      // 前回起動時のデータがあれば、通信を待たずに即描画する。
      // ただしこの時点ではサーバーの最新かどうか分からないため、dataFreshはfalseのまま
      // (=フル画面ローディングは消えるが、実際の編集操作は最新取得後まで無効化する。
      //   全シート一括保存(saveAll)のため、古いデータを基に保存すると他端末の変更を
      //   意図せず消してしまうおそれがある)
      // 権限(me)の入っていない古いキャッシュは使わない(権限がわからないまま表示しないため)
      const stored = readCachedData_();
      const cached = stored && stored.me?.role ? stored : null;
      if (cached) {
        applyLoadedData(cached);
        hasLoadedRef.current = true;
        setSaveState("idle");
        setLoading(false);
      }
      try {
        const data = await gasApi.getAll();
        if (cancelled) return;
        applyLoadedData(data);
        writeCachedData_(data);
        hasLoadedRef.current = true;
        setSaveState("idle");
        setDataFresh(true);
        try {
          const { projects: taskmaniaProjects } = await loadTaskmaniaProjects();
          if (!cancelled) setSubtasks((prev) => mergeTaskmaniaCompletion(prev, taskmaniaProjects));
        } catch {
          // タスクマニア側が読み込めなくても、カモの小屋自体の読み込みは成功扱いのまま続行する
        }
      } catch (e) {
        if (cancelled) return;
        if (cached) {
          // キャッシュ表示中の通信失敗。編集をいつまでも無効化したままにはできないため、
          // キャッシュを最新扱いにして進める(=フェイルオープン)。エラー自体は表示する。
          setDataFresh(true);
        }
        setLoadError(String(e.message || e));
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  // ========== 自動保存(800msデバウンス。初回ロード完了前は保存しない) ==========
  // TODO/サブタスクは他の15シートと切り離した軽量経路(saveTodos)で保存する。
  // 理由: 編集頻度が高く、全シート分の保存(saveAll)を毎回発生させるとGAS側の
  // 書き込みが重なって詰まりやすいため。
  const mainSaveDataRef = useRef(null);
  useEffect(() => {
    mainSaveDataRef.current = {
      materials,
      calendarEvents,
      bizPlanItems,
      products,
      productCategories,
      productAliases,
      saleOverrides,
      packagingExemptions,
      recipes,
      setBreakdowns,
      rebateClients,
      expenseRates,
      expenses,
      dailyMeta,
      mgmtBudgets,
      finBudgets,
      settings: { squareSyncFromSquare, onlineShopUrl },
      // サーバーは "admin" 以外の saveAll を拒否する(スタッフとして開いたまま管理者に変わった端末・古い画面の対策)
      loadedRole: role,
    };
  });
  useAutosave(hasLoadedRef, mainSaveDataRef, gasApi.saveAll, setSaveState, [
    materials,
    calendarEvents,
    bizPlanItems,
    products,
    productCategories,
    productAliases,
    saleOverrides,
    packagingExemptions,
    recipes,
    setBreakdowns,
    rebateClients,
    expenseRates,
    expenses,
    dailyMeta,
    mgmtBudgets,
    finBudgets,
    squareSyncFromSquare,
    onlineShopUrl,
  ], isAdmin);

  const todosSaveDataRef = useRef(null);
  useEffect(() => {
    todosSaveDataRef.current = { todos, subtasks };
  });
  useAutosave(hasLoadedRef, todosSaveDataRef, gasApi.saveTodos, setSaveState, [todos, subtasks]);

  // ========== 参照マップ ==========
  const materialMap = useMemo(() => Object.fromEntries(materials.map((m) => [m.id, m])), [materials]);
  const rawMaterials = materials.filter((m) => m.category === RAW);
  const packMaterials = materials.filter((m) => m.category === PACK);
  const productMap = useMemo(() => Object.fromEntries(products.map((p) => [p.id, p])), [products]);
  const singleProducts = products.filter((p) => p.kind !== "set");
  // 旧AppSheet由来のデータ等、日次集計シートの委託先列にIDでなく名前がそのまま
  // 入っているケースがあるため、IDと名前の両方でも引けるようにする
  const rebateMap = useMemo(() => {
    const map = {};
    rebateClients.forEach((c) => {
      map[c.id] = c;
      if (c.name) map[c.name] = c;
    });
    return map;
  }, [rebateClients]);
  const channelMap = useMemo(() => Object.fromEntries(salesChannels.map((c) => [c.id, c])), [salesChannels]);

  // ========== 原価計算 ==========
  const productCosts = useMemo(
    () => computeProductCosts({ products, recipes, setBreakdowns, materialMap }),
    [products, recipes, setBreakdowns, materialMap]
  );

  // 売上の商品名が商品マスタに無い場合でも、個別修正(saleId単位)またはエイリアス(rawName一括)
  // 設定があれば解決先の商品として扱う。個別修正が優先(同じ不明な商品名でも日によって実商品が
  // 違う場合に対応するため)。原価スナップショットは解決先の現在の原価でライブ再計算する
  // (未登録商品として0円でスタンプされている可能性があるため)。
  const resolvedSales = useMemo(
    () =>
      sales.map((s) => {
        const override = saleOverrides[s.id];
        if (override && override.productId) {
          const qty = Number(override.qty) || 0;
          const cost = productCosts[override.productId]?.原価 || 0;
          return { ...s, productId: override.productId, qty, unitCostAtSale: cost, costSubtotal: cost * qty };
        }
        const aliasTarget = productAliases[s.productId];
        if (!aliasTarget) return s;
        const cost = productCosts[aliasTarget]?.原価 || 0;
        return { ...s, productId: aliasTarget, unitCostAtSale: cost, costSubtotal: cost * s.qty };
      }),
    [sales, saleOverrides, productAliases, productCosts]
  );

  // ========== 日次・月次集計 ==========
  const allDates = useMemo(
    () => computeAllDates({ sales: resolvedSales, expenses, dailyMeta }),
    [resolvedSales, expenses, dailyMeta]
  );
  const settingDates = useMemo(
    () => computeSettingDates({ sales: resolvedSales, dailyMeta }),
    [resolvedSales, dailyMeta]
  );
  const dailyRows = useMemo(
    () => computeDailyRows({ allDates, sales: resolvedSales, expenses, dailyMeta, channelMap, rebateMap, productCosts }),
    [allDates, resolvedSales, expenses, dailyMeta, channelMap, rebateMap, productCosts]
  );
  const allYearMonths = useMemo(
    () => computeAllYearMonths({ dailyRows, mgmtBudgets, finBudgets }),
    [dailyRows, mgmtBudgets, finBudgets]
  );
  const monthlyRows = useMemo(
    () => computeMonthlyRows({ allYearMonths, dailyRows, mgmtBudgets, finBudgets }),
    [allYearMonths, dailyRows, mgmtBudgets, finBudgets]
  );

  // ========== サマリタブ用データ ==========
  const monthlyByChannel = useMemo(
    () => computeMonthlyByChannel({ dailyRows, monthChannel: summaryChannel, allYearMonths }),
    [dailyRows, summaryChannel, allYearMonths]
  );
  const monthlyChartData = useMemo(
    () => computeMonthlyChartData({ monthlyByChannel, monthMetric: summaryMetric, monthChannel: summaryChannel, mgmtBudgets }),
    [monthlyByChannel, summaryMetric, summaryChannel, mgmtBudgets]
  );
  const dailyChartData = useMemo(
    () => computeDailyChartData({ dailyRows, dayChannel: summaryChannel, dayMetric: summaryMetric, dayYearMonth: summaryYearMonth }),
    [dailyRows, summaryChannel, summaryMetric, summaryYearMonth]
  );
  const customerChartData = useMemo(
    () => computeCustomerChartData({ dailyRows, customerChannel, customerPeriod, customerYearMonth, allYearMonths }),
    [dailyRows, customerChannel, customerPeriod, customerYearMonth, allYearMonths]
  );
  const productSalesRanking = useMemo(
    () => computeProductSalesRanking({ sales: resolvedSales, productMap }),
    [resolvedSales, productMap]
  );
  const dataGaps = useMemo(
    () =>
      computeDataGaps({
        settingDates,
        dailyMeta,
        sales: resolvedSales,
        productMap,
        expenses,
        products,
        productCosts,
        materials,
        packagingExemptIds: packagingExemptions,
      }),
    [settingDates, dailyMeta, resolvedSales, productMap, expenses, products, productCosts, materials, packagingExemptions]
  );

  // ========== ハンドラ: 材料マスタ ==========
  // 材料・商品は既存データ(原材料・資材マスタ/レシピ/セット内訳マスタ)が名前をキーにしているため、
  // id = name として扱う。名前の変更は commitMaterialRename/updateProductBasicFields で
  // レシピ・セット内訳側の参照も連動して書き換える(id自体は編集中は変えず、確定時にのみ変更する)。
  const addMaterial = () => {
    const trimmed = materialForm.name.trim();
    if (!trimmed || materialForm.unitPrice === "") return;
    if (materials.some((m) => m.id === trimmed)) return; // 同名は追加しない
    setMaterials((prev) => [...prev, { id: trimmed, name: trimmed, category: materialForm.category, unit: materialForm.unit, unitPrice: Number(materialForm.unitPrice) }]);
    setMaterialForm({ name: "", category: RAW, unit: "g", unitPrice: "" });
  };
  const updateMaterial = (id, field, value) => {
    setMaterials((prev) => prev.map((m) => (m.id === id ? { ...m, [field]: field === "unitPrice" ? Number(value) : value } : m)));
  };
  const commitMaterialRename = (id) => {
    const material = materials.find((m) => m.id === id);
    if (!material) return;
    const trimmed = (material.name || "").trim();
    if (!trimmed || trimmed === id) return;
    if (materials.some((m) => m.id !== id && m.id === trimmed)) return; // 既存の別材料と同名なら変更しない
    setMaterials((prev) => prev.map((m) => (m.id === id ? { ...m, id: trimmed, name: trimmed } : m)));
    setRecipes((prev) => {
      const next = {};
      Object.keys(prev).forEach((pid) => {
        const r = prev[pid];
        next[pid] = {
          ...r,
          ingredients: r.ingredients.map((ing) => (ing.materialId === id ? { ...ing, materialId: trimmed } : ing)),
          packaging: r.packaging.map((pk) => (pk.materialId === id ? { ...pk, materialId: trimmed } : pk)),
        };
      });
      return next;
    });
    setSetBreakdowns((prev) => {
      const next = {};
      Object.keys(prev).forEach((pid) => {
        next[pid] = prev[pid].map((row) => (row.kind === "material" && row.refId === id ? { ...row, refId: trimmed } : row));
      });
      return next;
    });
  };
  const removeMaterial = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setMaterials((prev) => prev.filter((m) => m.id !== id));
  };

  // --- ハンドラ: 販売先(委託先)マスタ ---
  const addRebateClient = () => {
    if (!rebateForm.name || rebateForm.rate === "") return;
    setRebateClients((prev) => [...prev, { id: uid(), name: rebateForm.name, rate: Number(rebateForm.rate) / 100, memo: rebateForm.memo }]);
    setRebateForm({ name: "", rate: "", memo: "" });
  };
  const updateRebateClient = (id, field, value) => {
    setRebateClients((prev) =>
      prev.map((c) => (c.id === id ? { ...c, [field]: field === "rate" ? Number(value) / 100 : value } : c))
    );
  };
  const removeRebateClient = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setRebateClients((prev) => prev.filter((c) => c.id !== id));
  };

  // ========== ハンドラ: 商品・レシピ ==========
  // active未設定(undefined)は「有効」として扱う(既存商品の後方互換のため)
  const toggleProductActive = (id) => {
    setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, active: p.active === false } : p)));
  };
  // 米チャレ！の収支に取り込む商品の目印(komechalle 列。Komechalle.gs の komechalleExport が使う)
  const toggleProductKomechalle = (id) => {
    setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, komechalle: !p.komechalle } : p)));
  };

  // 商品マスタ一覧の「編集」ボタン(クイック編集モーダル)から、商品名・区分・価格をまとめて
  // 確定する。id=商品名のため、名前変更時はレシピ・セット内訳側の参照付け替えも合わせて行う。
  const updateProductBasicFields = (id, { name, kind, price }) => {
    const trimmed = (name || "").trim();
    if (!trimmed) return;
    const nameTaken = trimmed !== id && products.some((p) => p.id !== id && p.id === trimmed);
    const newId = nameTaken ? id : trimmed;

    setProducts((prev) => prev.map((p) => (p.id === id ? { ...p, id: newId, name: newId === id ? p.name : trimmed, kind, price: Number(price) || 0 } : p)));

    if (newId !== id) {
      setRecipes((prev) => {
        if (!(id in prev)) return prev;
        const next = { ...prev };
        next[newId] = next[id];
        delete next[id];
        return next;
      });
      setSetBreakdowns((prev) => {
        const next = {};
        Object.keys(prev).forEach((pid) => {
          const rows = prev[pid].map((row) => (row.kind === "component" && row.refId === id ? { ...row, refId: newId } : row));
          next[pid === id ? newId : pid] = rows;
        });
        return next;
      });
    }
  };

  // --- 商品カテゴリ一覧(設定タブで編集) ---
  const addProductCategory = (name) => {
    const trimmed = name.trim();
    if (!trimmed || productCategories.includes(trimmed)) return;
    setProductCategories((prev) => [...prev, trimmed]);
  };
  const removeProductCategory = (name) => {
    setProductCategories((prev) => prev.filter((c) => c !== name));
  };

  // --- 商品編集ドラフト(検索/新規登録→編集画面→「保存」で初めて確定するまでの一時編集state) ---
  const buildDraftFromProduct = (product) => {
    const recipe = getRecipe(recipes, product.id);
    return {
      id: product.id,
      isNew: false,
      name: product.name,
      price: product.price,
      kind: product.kind || "single",
      category: product.category || "",
      servings: recipe.servings,
      ingredients: recipe.ingredients,
      packaging: recipe.packaging,
      breakdown: getBreakdown(setBreakdowns, product.id),
      procedure: product.procedure || "",
    };
  };
  const buildNewDraft = (name, kind) => ({
    id: name,
    isNew: true,
    name,
    price: 0,
    kind,
    category: "",
    servings: 1,
    ingredients: [],
    packaging: [],
    breakdown: [],
    procedure: "",
  });
  const openProductDraft = (product) => {
    const draft = buildDraftFromProduct(product);
    setProductDraft(draft);
    setProductDraftSnapshot(JSON.stringify(draft));
    setProductQuery("");
    setComboOpen(false);
  };
  const openNewProductDraft = (name, kind) => {
    setProductDraft(buildNewDraft(name, kind));
    setProductDraftSnapshot(null);
    setProductQuery("");
    setComboOpen(false);
  };
  const isProductDraftDirty = () => {
    if (!productDraft) return false;
    if (productDraft.isNew) return true;
    return JSON.stringify(productDraft) !== productDraftSnapshot;
  };
  const requestOpenProduct = (product) => {
    if (isProductDraftDirty()) {
      setPendingProductSwitch(() => () => openProductDraft(product));
      return;
    }
    openProductDraft(product);
  };
  const requestCreateProduct = (name) => {
    const trimmed = name.trim();
    if (!trimmed) return;
    const existing = products.find((p) => p.id === trimmed);
    const action = existing ? () => openProductDraft(existing) : () => openNewProductDraft(trimmed, kindMode);
    if (isProductDraftDirty()) {
      setPendingProductSwitch(() => action);
      return;
    }
    action();
  };
  // 「新規登録」ボタン: 検索欄への入力に関わらず、空欄の商品名から新規作成フォームを開く
  const requestCreateBlankProduct = () => {
    const action = () => openNewProductDraft("", kindMode);
    if (isProductDraftDirty()) {
      setPendingProductSwitch(() => action);
      return;
    }
    action();
  };
  const confirmDiscardAndSwitchProduct = () => {
    const action = pendingProductSwitch;
    setPendingProductSwitch(null);
    if (action) action();
  };
  const cancelPendingProductSwitch = () => setPendingProductSwitch(null);

  // ヌケモレチェックから商品編集へ直接ジャンプ(既存商品は開く、未登録なら新規登録フォームを開く)
  const jumpToProductInMaster = (name) => {
    setTab("master");
    setMasterSubTab("products");
    const existing = products.find((p) => p.id === name || p.name === name);
    if (existing) {
      requestOpenProduct(existing);
    } else {
      requestCreateProduct(name);
    }
  };

  // ヌケモレチェックの「商品マスタに無い(不明)」商品名を、既存商品の売上としてマージする
  const mergeProductAlias = (rawName, productId) => {
    if (!rawName || !productId) return;
    setProductAliases((prev) => ({ ...prev, [rawName]: productId }));
  };
  const removeProductAlias = (rawName) => {
    setProductAliases((prev) => {
      const next = { ...prev };
      delete next[rawName];
      return next;
    });
  };

  // ヌケモレチェックの「商品マスタに無い(不明)」明細1行を、個別に商品・数量を指定して解決する
  const setSaleOverride = (saleId, productId, qty) => {
    if (!saleId || !productId) return;
    setSaleOverrides((prev) => ({ ...prev, [saleId]: { productId, qty: Number(qty) || 0 } }));
  };
  const removeSaleOverride = (saleId) => {
    setSaleOverrides((prev) => {
      const next = { ...prev };
      delete next[saleId];
      return next;
    });
  };

  // ヌケモレチェック「商品マスタで包材費が0円」を個別に「不要」扱いにする(トグル)
  const togglePackagingExempt = (productId) => {
    setPackagingExemptions((prev) =>
      prev.includes(productId) ? prev.filter((id) => id !== productId) : [...prev, productId]
    );
  };

  // ヌケモレチェックから材料・包材マスタの該当行へ直接ジャンプ
  const jumpToMaterialInMaster = (name) => {
    setTab("master");
    setMasterSubTab("materials");
    setMaterialListOpen(true);
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        document.getElementById(`material-row-${name}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
      });
    });
  };

  const saveProductDraft = () => {
    if (!productDraft) return;
    const { id, name, price, kind, category, servings, ingredients, packaging, breakdown, procedure, isNew } = productDraft;
    const trimmedName = (name || "").trim();
    if (!trimmedName) return;

    if (isNew) {
      const finalId = trimmedName;
      if (products.some((p) => p.id === finalId)) return; // 同名の商品が既にある場合は登録しない
      setProducts((prev) => [...prev, { id: finalId, name: trimmedName, price, kind, category, procedure, active: true }]);
      setRecipes((prev) => ({ ...prev, [finalId]: { servings, ingredients, packaging } }));
      setSetBreakdowns((prev) => ({ ...prev, [finalId]: breakdown }));
    } else {
      // id=商品名のため、名前変更時はレシピ・セット内訳(自分自身・他商品からの構成商品参照)の
      // キー/参照付け替えも合わせて行う。既存の別商品と同名になる場合は名前変更のみ取り消す。
      const nameTaken = trimmedName !== id && products.some((p) => p.id !== id && p.id === trimmedName);
      const finalId = nameTaken ? id : trimmedName;

      setProducts((prev) =>
        prev.map((p) => (p.id === id ? { ...p, id: finalId, name: finalId === id ? p.name : trimmedName, price, kind, category, procedure } : p))
      );
      setRecipes((prev) => {
        const next = { ...prev };
        if (finalId !== id) delete next[id];
        next[finalId] = { servings, ingredients, packaging };
        return next;
      });
      setSetBreakdowns((prev) => {
        const next = { ...prev };
        if (finalId !== id) delete next[id];
        next[finalId] = breakdown;
        if (finalId !== id) {
          Object.keys(next).forEach((pid) => {
            next[pid] = next[pid].map((row) => (row.kind === "component" && row.refId === id ? { ...row, refId: finalId } : row));
          });
        }
        return next;
      });
    }
    setProductDraft(null);
    setProductDraftSnapshot(null);
  };
  const cancelProductDraft = () => {
    setProductDraft(null);
    setProductDraftSnapshot(null);
  };

  const updateDraftField = (field, value) => {
    setProductDraft((prev) => ({ ...prev, [field]: field === "price" ? Number(value) : value }));
  };
  const updateDraftServings = (rawValue) => {
    const value = rawValue === "" ? "" : Number(rawValue);
    setProductDraft((prev) => ({ ...prev, servings: value }));
  };
  const addDraftIngredientRow = (kind) => {
    const defaultMaterial = kind === "ingredients" ? rawMaterials[0]?.id : packMaterials[0]?.id;
    const defaultAmount = kind === "packaging" ? 1 : 0;
    setProductDraft((prev) => ({ ...prev, [kind]: [...prev[kind], { id: uid(), materialId: defaultMaterial, amount: defaultAmount }] }));
  };
  const updateDraftIngredientRow = (kind, rowId, field, value) => {
    setProductDraft((prev) => ({
      ...prev,
      [kind]: prev[kind].map((row) =>
        row.id === rowId ? { ...row, [field]: field === "amount" ? (value === "" ? "" : Number(value)) : value } : row
      ),
    }));
  };
  const removeDraftIngredientRow = (kind, rowId) => {
    setProductDraft((prev) => ({ ...prev, [kind]: prev[kind].filter((row) => row.id !== rowId) }));
  };
  const addDraftBreakdownRow = (kind) => {
    const defaultRef = kind === "component" ? singleProducts.find((p) => p.id !== productDraft.id)?.id : packMaterials[0]?.id;
    setProductDraft((prev) => ({ ...prev, breakdown: [...prev.breakdown, { id: uid(), kind, refId: defaultRef, qty: 1 }] }));
  };
  const updateDraftBreakdownRow = (rowId, field, value) => {
    setProductDraft((prev) => ({
      ...prev,
      breakdown: prev.breakdown.map((row) =>
        row.id === rowId ? { ...row, [field]: field === "qty" ? (value === "" ? "" : Number(value)) : value } : row
      ),
    }));
  };
  const removeDraftBreakdownRow = (rowId) => {
    setProductDraft((prev) => ({ ...prev, breakdown: prev.breakdown.filter((row) => row.id !== rowId) }));
  };

  const draftCost = useMemo(() => {
    if (!productDraft) return null;
    const mergedProducts = [
      ...products.filter((p) => p.id !== productDraft.id),
      { id: productDraft.id, name: productDraft.name, price: productDraft.price, kind: productDraft.kind },
    ];
    const mergedRecipes = {
      ...recipes,
      [productDraft.id]: { servings: productDraft.servings, ingredients: productDraft.ingredients, packaging: productDraft.packaging },
    };
    const mergedBreakdowns = { ...setBreakdowns, [productDraft.id]: productDraft.breakdown };
    const costs = computeProductCosts({ products: mergedProducts, recipes: mergedRecipes, setBreakdowns: mergedBreakdowns, materialMap });
    return costs[productDraft.id];
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productDraft, products, recipes, setBreakdowns, materialMap]);

  // 検索・登録モードのトグルを、編集中商品の区分と同期させる
  useEffect(() => {
    if (productDraft) setKindMode(productDraft.kind || "single");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productDraft?.id]);

  useEffect(() => {
    if (editingRatio) return;
    if (!productDraft || !draftCost) {
      setCostRatioDraft("");
      return;
    }
    const ratio = productDraft.price > 0 ? (draftCost.原価 / productDraft.price) * 100 : 0;
    setCostRatioDraft(ratio ? ratio.toFixed(1) : "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [productDraft?.id, productDraft?.price, draftCost?.原価, editingRatio]);

  const handleCostRatioChange = (value) => {
    setCostRatioDraft(value);
    const rate = Number(value);
    if (!draftCost || !rate || rate <= 0) return;
    const rawPrice = draftCost.原価 / (rate / 100);
    const newPrice = Math.ceil(rawPrice / 50) * 50;
    updateDraftField("price", newPrice);
  };

  const comboMatches = productQuery.trim()
    ? products.filter((p) => p.kind === kindMode && p.name.toLowerCase().includes(productQuery.toLowerCase()))
    : products.filter((p) => p.kind === kindMode);
  const exactMatchExists = products.some((p) => p.kind === kindMode && p.name === productQuery.trim());

  // ========== ハンドラ: 経費・日次設定(売上はSquareから同期される想定のため、追加ハンドラはなし) ==========
  const isHourlyExpenseItem = (item) => Object.prototype.hasOwnProperty.call(expenseRates, item);
  const expenseItemOptions = [
    RAW_MATERIAL_ITEM,
    ...Object.keys(expenseRates).filter((it) => it !== RAW_MATERIAL_ITEM),
    ...FIXED_EXPENSE_ITEMS.filter((it) => it !== RAW_MATERIAL_ITEM),
  ];
  const addExpense = () => {
    const isHourly = isHourlyExpenseItem(expenseForm.item);
    let amount;
    if (isHourly) {
      if (!expenseForm.hours) return;
      amount = Number(expenseForm.hours) * (expenseRates[expenseForm.item] || 0);
    } else {
      if (!expenseForm.amount) return;
      amount = Number(expenseForm.amount);
    }
    const entry = { id: uid(), date: expenseForm.date, item: expenseForm.item, amount, memo: expenseForm.memo.trim() };
    if (isHourly) entry.hours = Number(expenseForm.hours);
    setExpenses((prev) => [...prev, entry]);
    setExpenseForm((f) => ({ ...f, amount: "", hours: "" }));
  };
  const removeExpense = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setExpenses((prev) => prev.filter((x) => x.id !== id));
  };
  // 登録済みの経費(金額・購入先)を直接修正する(自動計算された金額が実態と違う場合や、
  // 購入先の入力漏れの後追い用。時間(hours)は自動計算の元データとして残したまま上書きする)
  const updateExpenseField = (id, field, value) => {
    setExpenses((prev) => prev.map((x) => (x.id === id ? { ...x, [field]: field === "amount" ? Number(value) || 0 : value } : x)));
  };
  // カレンダーのhibi日から直接、利用料(店舗利用料等)だけを登録するための専用ハンドラ(expenseFormは触らない)
  const addHibiFee = (date, item, hours) => {
    if (!item || !hours) return;
    const amount = Number(hours) * (expenseRates[item] || 0);
    setExpenses((prev) => [...prev, { id: uid(), date, item, amount, hours: Number(hours) }]);
  };
  const updateExpenseRate = (item, value) => setExpenseRates((prev) => ({ ...prev, [item]: Number(value) || 0 }));
  const addExpenseRate = () => {
    const trimmed = expenseRateForm.name.trim();
    if (!trimmed) return;
    setExpenseRates((prev) => ({ ...prev, [trimmed]: Number(expenseRateForm.rate) || 0 }));
    setExpenseRateForm({ name: "", rate: "" });
  };
  const removeExpenseRate = (item) => {
    if (!window.confirm("削除しますか？")) return;
    setExpenseRates((prev) => {
      const next = { ...prev };
      delete next[item];
      return next;
    });
  };

  // --- ハンドラ: TODO・サブタスク ---
  const addTodo = () => {
    if (!todoForm.task.trim()) return;
    const id = uid();
    setTodos((prev) => [...prev, { id, ...todoForm, snoozed: false }]);
    setTodoForm((f) => ({ ...f, task: "", deadline: "" }));
    setExpandedTaskId(id);
  };
  // カレンダーの日別詳細から、TODOタブのフォームとは独立にその場でタスクを追加する
  const addTodoWithDeadline = (date, category, task) => {
    if (!task.trim()) return;
    setTodos((prev) => [...prev, { id: uid(), category, task: task.trim(), deadline: date, status: "未着手", snoozed: false }]);
  };
  const updateTodo = (id, field, value) => setTodos((prev) => prev.map((t) => (t.id === id ? { ...t, [field]: value } : t)));
  const toggleTodoSnooze = (id) => setTodos((prev) => prev.map((t) => (t.id === id ? { ...t, snoozed: !t.snoozed } : t)));
  const removeTodo = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setTodos((prev) => prev.filter((t) => t.id !== id));
    setSubtasks((prev) => prev.filter((s) => s.parentTaskId !== id));
  };
  const getSubtaskForm = (taskId) =>
    subtaskForms[taskId] || { name: "", assignee: STAFF_OPTIONS[0], deadline: "", status: "未着手" };
  const setSubtaskFormField = (taskId, field, value) =>
    setSubtaskForms((prev) => ({ ...prev, [taskId]: { ...getSubtaskForm(taskId), [field]: value } }));
  const addSubtask = (taskId) => {
    const f = getSubtaskForm(taskId);
    if (!f.name.trim()) return;
    setSubtasks((prev) => [...prev, { id: uid(), parentTaskId: taskId, ...f, snoozed: false }]);
    setSubtaskForms((prev) => ({ ...prev, [taskId]: { name: "", assignee: STAFF_OPTIONS[0], deadline: "", status: "未着手" } }));
  };
  const updateSubtask = (id, field, value) => setSubtasks((prev) => prev.map((s) => (s.id === id ? { ...s, [field]: value, ...(field === "status" ? { statusUpdatedAt: Date.now() } : {}) } : s)));
  const toggleSubtaskSnooze = (id) => setSubtasks((prev) => prev.map((s) => (s.id === id ? { ...s, snoozed: !s.snoozed } : s)));
  const removeSubtask = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setSubtasks((prev) => prev.filter((s) => s.id !== id));
  };
  // サブタスクの並び替え(同じタスク内で1つ上/下と入れ替える)
  const moveSubtask = (taskId, subtaskId, direction) => {
    setSubtasks((prev) => {
      const taskItems = prev.filter((s) => s.parentTaskId === taskId);
      const idx = taskItems.findIndex((s) => s.id === subtaskId);
      const swapIdx = idx + direction;
      if (swapIdx < 0 || swapIdx >= taskItems.length) return prev;
      const a = taskItems[idx];
      const b = taskItems[swapIdx];
      const next = [...prev];
      const aFullIdx = next.findIndex((s) => s.id === a.id);
      const bFullIdx = next.findIndex((s) => s.id === b.id);
      [next[aFullIdx], next[bFullIdx]] = [next[bFullIdx], next[aFullIdx]];
      return next;
    });
  };

  const setDayField = (date, field, value) => setDailyMeta((prev) => ({ ...prev, [date]: { ...prev[date], [field]: value } }));

  // --- ハンドラ: カレンダー(出店計画・イベント予定) ---
  const addCalendarEvent = (date, title, memo, channelId) => {
    if (!date || !title.trim()) return;
    setCalendarEvents((prev) => [...prev, { id: uid(), date, title: title.trim(), memo: memo || "", channelId: channelId || "" }]);
  };
  const updateCalendarEvent = (id, field, value) =>
    setCalendarEvents((prev) => prev.map((e) => (e.id === id ? { ...e, [field]: value } : e)));
  const removeCalendarEvent = (id) => {
    if (!window.confirm("削除しますか？")) return;
    setCalendarEvents((prev) => prev.filter((e) => e.id !== id));
  };
  // 別日への複製や「同じ内容で予定を増やす」用途のコピー(タイトルに"（コピー）"を付けて末尾に追加)
  const duplicateCalendarEvent = (id) => {
    setCalendarEvents((prev) => {
      const src = prev.find((e) => e.id === id);
      if (!src) return prev;
      return [...prev, { ...src, id: uid(), title: `${src.title}（コピー）` }];
    });
  };
  // --- ハンドラ: 事業計画 ---
  const addBizPlanItem = (title) => {
    const trimmed = title.trim();
    if (!trimmed) return;
    setBizPlanItems((prev) => [...prev, { id: uid(), title: trimmed, url: "", memo: "" }]);
  };
  const updateBizPlanItem = (id, field, value) =>
    setBizPlanItems((prev) => prev.map((it) => (it.id === id ? { ...it, [field]: value } : it)));
  // 事業計画セクションの並び替え(1つ上/下と入れ替える)
  const moveBizPlanItem = (id, direction) => {
    setBizPlanItems((prev) => {
      const idx = prev.findIndex((it) => it.id === id);
      const swapIdx = idx + direction;
      if (idx < 0 || swapIdx < 0 || swapIdx >= prev.length) return prev;
      const next = [...prev];
      [next[idx], next[swapIdx]] = [next[swapIdx], next[idx]];
      return next;
    });
  };
  const removeBizPlanItem = async (id) => {
    if (!window.confirm("このセクションを削除しますか？添付ファイルもすべて削除されます。")) return;
    setBizPlanItems((prev) => prev.filter((it) => it.id !== id));
    setBizPlanFiles((prev) => prev.filter((f) => f.itemId !== id));
    try {
      await gasApi.removeBizPlanItem(id);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    }
  };
  // サムネイル・添付ファイルはDriveへ即時保存するため、saveAllのデバウンスとは切り離す
  const addBizPlanFile = async (itemId, kind, fileName, mimeType, dataUrl) => {
    const record = await gasApi.addBizPlanFile(itemId, kind, fileName, mimeType, dataUrl);
    setBizPlanFiles((prev) => [...prev.filter((f) => !(kind === "thumbnail" && f.itemId === itemId && f.kind === "thumbnail")), record]);
    return record;
  };
  const removeBizPlanFile = async (fileId) => {
    await gasApi.removeBizPlanFile(fileId);
    setBizPlanFiles((prev) => prev.filter((f) => f.id !== fileId));
  };

  // --- ハンドラ: サマリ画像(今月実績の上のカルーセル。Driveへ即時保存) ---
  const addSummaryImage = async (fileName, dataUrl) => {
    const record = await gasApi.addSummaryImage(fileName, dataUrl);
    setSummaryImages((prev) => [...prev, record]);
    return record;
  };
  const removeSummaryImage = async (imageId) => {
    await gasApi.removeSummaryImage(imageId);
    setSummaryImages((prev) => prev.filter((img) => img.id !== imageId));
  };

  const setMgmtBudgetField = (ym, field, value) =>
    setMgmtBudgets((prev) => ({
      ...prev,
      [ym]: { ...(prev[ym] || { salesBudget: 0, costRatio: 0, profitBudget: 0 }), [field]: Number(value) || 0 },
    }));
  const addTarget = () => {
    if (!targetForm.month) return;
    const [y, m] = targetForm.month.split("-");
    const ym = `${y}/${m}`;
    setMgmtBudgets((prev) => ({
      ...prev,
      [ym]: {
        salesBudget: Number(targetForm.salesBudget) || 0,
        costRatio: Number(targetForm.costRatio) || 0,
        profitBudget: Number(targetForm.profitBudget) || 0,
      },
    }));
    setTargetForm({ month: "", salesBudget: "", costRatio: "", profitBudget: "" });
  };
  const removeTargetMonth = (ym) => {
    if (!window.confirm("削除しますか？")) return;
    setMgmtBudgets((prev) => {
      const next = { ...prev };
      delete next[ym];
      return next;
    });
    if (editingTargetMonth === ym) setEditingTargetMonth(null);
  };
  // --- ハンドラ: Square連携 ---
  const confirmSquareSyncToggle = () => {
    setSquareSyncFromSquare((v) => !v);
    setSquareSyncConfirmOpen(false);
  };
  const runSyncCatalogFromSquare = async () => {
    setSquareSyncing(true);
    try {
      const res = await gasApi.syncCatalogFromSquare();
      if (res.products) setProducts(res.products);
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    } finally {
      setSquareSyncing(false);
    }
  };
  const runRecalcZeroCostSales = async () => {
    setRecalcZeroCostRunning(true);
    setRecalcZeroCostResult(null);
    try {
      const res = await gasApi.recalcZeroCostSales();
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
      setRecalcZeroCostResult(res.updated || 0);
      if (res.updated > 0) {
        const fresh = await gasApi.getAll();
        setSales(fresh.sales || []);
      }
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    } finally {
      setRecalcZeroCostRunning(false);
    }
  };
  const runSyncSalesFromSquare = async () => {
    setSalesSyncing(true);
    try {
      const res = await gasApi.syncSalesFromSquare();
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
      const fresh = await gasApi.getAll();
      setSales(fresh.sales || []);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    } finally {
      setSalesSyncing(false);
    }
  };
  // Squareを使わずレジ代わりに直接記録する売上追加(1回の会計ぶん=複数商品をまとめて送る)。
  // Squareへの入れ忘れ・入力ミスの後追いにも使える
  // 登録に失敗したら例外を投げる(RegisterCard がカートを残してエラーを表示する)
  const [manualSaleAdding, setManualSaleAdding] = useState(false);
  const addManualSales = async (date, items) => {
    setManualSaleAdding(true);
    try {
      const res = await gasApi.addManualSales(date, items);
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
      // 売上を持っているのは管理者だけ(スタッフには売上を送らない)
      if (isAdmin) {
        try {
          const fresh = await gasApi.getAll();
          setSales(fresh.sales || []);
        } catch (e) {
          // 登録自体は成功しているので、再読み込みの失敗はエラー扱いにしない
          // eslint-disable-next-line no-console
          console.error(e);
        }
      }
    } finally {
      setManualSaleAdding(false);
    }
  };
  // --- ハンドラ: BASE連携 ---
  const runSyncProductsToBase = async () => {
    setBaseSyncing(true);
    try {
      const res = await gasApi.syncProductsToBase();
      if (res.products) setProducts(res.products);
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    } finally {
      setBaseSyncing(false);
    }
  };
  const runSyncOrdersFromBase = async () => {
    setBaseOrdersSyncing(true);
    try {
      const res = await gasApi.syncOrdersFromBase();
      if (res.squareSyncLog) setSquareSyncLog(res.squareSyncLog);
      const fresh = await gasApi.getAll();
      setSales(fresh.sales || []);
    } catch (e) {
      // eslint-disable-next-line no-console
      console.error(e);
    } finally {
      setBaseOrdersSyncing(false);
    }
  };

  // --- ハンドラ: 設定(todoビジュアル画像・アプリアイコン) ---
  const saveTodoVisual = async (dataUrl) => {
    setTodoVisualSaving(true);
    try {
      const res = await gasApi.saveTodoVisual(dataUrl);
      setTodoVisual(res.todoVisual || "");
    } finally {
      setTodoVisualSaving(false);
    }
  };

  const saveAppIcon = async (dataUrl) => {
    setAppIconSaving(true);
    try {
      const res = await gasApi.saveAppIcon(dataUrl);
      setAppIcon(res.appIcon || "");
      cacheAppIcon(res.appIcon || "");
    } finally {
      setAppIconSaving(false);
    }
  };

  const appIconSrc = appIcon || `${import.meta.env.BASE_URL}icon-192.png`;

  // スタッフ(と権限がわからない間)は todo とレジ入力だけ。許可していないタブが選ばれていたら todo に戻す
  const allowedTabKeys = tabsForRole(role).map((t) => t.key);
  const tabAllowed = allowedTabKeys.includes(tab);
  const currentTab = tabAllowed ? tab : "todo";
  // role が決まるまでは tab を書き換えない(読み込み中に todo へ変えると、管理者の最初のタブがサマリにならないため)。
  // 決まるまでの表示は currentTab で todo に寄せている
  useEffect(() => {
    if (role && !tabAllowed) setTab("todo");
  }, [role, tabAllowed]);

  if (loading) {
    return (
      <div className="min-h-screen bg-gradient-to-b from-amber-50 via-stone-50 to-stone-50 flex flex-col items-center justify-center gap-4 text-stone-500 text-sm overflow-hidden">
        <div className="relative flex items-center justify-center">
          <span className="absolute inset-0 rounded-full bg-amber-200/50 blur-2xl scale-110" />
          <img src={appIconSrc} alt="" className="relative w-40 h-40 animate-pulse drop-shadow-lg" />
        </div>
        <p className="font-display tracking-wide text-stone-400">読み込み中…</p>
        <WanderingDuck />
      </div>
    );
  }

  return (
    <>
      {!dataFresh && (
        <div className="fixed top-2 inset-x-0 z-50 flex justify-center pointer-events-none">
          <span className="bg-stone-900/85 text-white text-xs rounded-full px-3 py-1.5 shadow-lg">
            前回のデータを表示中・最新を確認しています…
          </span>
        </div>
      )}
      <div
        className={`min-h-screen bg-gradient-to-b from-amber-50/60 via-stone-50 to-stone-50 text-stone-900 font-sans md:flex md:items-start md:gap-6 md:max-w-6xl md:mx-auto md:px-4 md:py-6${
          dataFresh ? "" : " pointer-events-none select-none opacity-75"
        }`}
      >
      <Sidebar
        tab={currentTab}
        setTab={setTab}
        open={sidebarOpen}
        onClose={() => setSidebarOpen(false)}
        onlineShopUrl={onlineShopUrl}
        role={role}
      />

      <div className="min-w-0 flex-1 max-w-5xl mx-auto px-4 py-6 md:px-0 md:py-0 space-y-6">
        <header className="relative overflow-hidden rounded-3xl bg-white border border-stone-200/70 shadow-sm shadow-stone-300/30 px-5 py-4">
          <div className="pointer-events-none absolute -top-10 -right-10 w-40 h-40 rounded-full bg-amber-100/70 blur-3xl" />
          <div className="relative flex items-center justify-between gap-3 flex-wrap">
            <div className="flex items-center gap-3.5">
              <button
                onClick={() => setSidebarOpen(true)}
                className="md:hidden shrink-0 text-stone-600 hover:text-stone-900 border border-stone-200/70 rounded-xl p-2"
                aria-label="メニューを開く"
              >
                <Menu size={20} />
              </button>
              <img src={appIconSrc} alt="" className="w-12 h-12 shrink-0 rounded-xl shadow-sm" />
              <div>
                <p className="text-[11px] tracking-[0.2em] text-amber-700 font-semibold uppercase">カモの小屋 収益分析</p>
                <h1 className="font-display text-2xl font-bold mt-1 text-stone-900">カモの小屋！</h1>
                {isAdmin && (
                  <p className="text-sm text-stone-500 mt-1">商品マスタで計算した原価が、売上の日次・月次集計にそのまま連動します。</p>
                )}
              </div>
            </div>
            <SaveIndicator state={saveState} loadError={loadError} />
          </div>
        </header>

        {currentTab === "input" && !isAdmin && (
          <RegisterCard
            products={products}
            productCategories={productCategories}
            manualSaleAdding={manualSaleAdding}
            addManualSales={addManualSales}
          />
        )}

        {currentTab === "input" && isAdmin && (
          <InputTab
            subTab={inputSubTab}
            setSubTab={setInputSubTab}
            salesSyncing={salesSyncing}
            runSyncSalesFromSquare={runSyncSalesFromSquare}
            baseOrdersSyncing={baseOrdersSyncing}
            runSyncOrdersFromBase={runSyncOrdersFromBase}
            manualSaleAdding={manualSaleAdding}
            addManualSales={addManualSales}
            productCategories={productCategories}
            targetForm={targetForm}
            setTargetForm={setTargetForm}
            addTarget={addTarget}
            targetListOpen={targetListOpen}
            setTargetListOpen={setTargetListOpen}
            mgmtBudgets={mgmtBudgets}
            editingTargetMonth={editingTargetMonth}
            setEditingTargetMonth={setEditingTargetMonth}
            removeTargetMonth={removeTargetMonth}
            setMgmtBudgetField={setMgmtBudgetField}
            settingDates={settingDates}
            dailyMeta={dailyMeta}
            channelMap={channelMap}
            salesChannels={salesChannels}
            rebateClients={rebateClients}
            setDayField={setDayField}
            expenseForm={expenseForm}
            setExpenseForm={setExpenseForm}
            isHourlyExpenseItem={isHourlyExpenseItem}
            expenseItemOptions={expenseItemOptions}
            expenseRates={expenseRates}
            addExpense={addExpense}
            expenses={expenses}
            removeExpense={removeExpense}
            updateExpenseField={updateExpenseField}
            dataGaps={dataGaps}
            onEditProduct={jumpToProductInMaster}
            onEditMaterial={jumpToMaterialInMaster}
            products={products}
            saleOverrides={saleOverrides}
            setSaleOverride={setSaleOverride}
            packagingExemptions={packagingExemptions}
            togglePackagingExempt={togglePackagingExempt}
          />
        )}

        {currentTab === "calendar" && (
          <CalendarTab
            calendarEvents={calendarEvents}
            addCalendarEvent={addCalendarEvent}
            updateCalendarEvent={updateCalendarEvent}
            removeCalendarEvent={removeCalendarEvent}
            duplicateCalendarEvent={duplicateCalendarEvent}
            dailyMeta={dailyMeta}
            setDayField={setDayField}
            salesChannels={salesChannels}
            rebateClients={rebateClients}
            todos={todos}
            addTodoWithDeadline={addTodoWithDeadline}
            updateTodo={updateTodo}
            removeTodo={removeTodo}
            expenses={expenses}
            expenseRates={expenseRates}
            addHibiFee={addHibiFee}
            removeExpense={removeExpense}
          />
        )}

        {currentTab === "management" && (
          <SummaryTab
            images={summaryImages}
            summaryPeriod={summaryPeriod}
            setSummaryPeriod={setSummaryPeriod}
            summaryMetric={summaryMetric}
            setSummaryMetric={setSummaryMetric}
            summaryChannel={summaryChannel}
            setSummaryChannel={setSummaryChannel}
            summaryYearMonth={summaryYearMonth}
            setSummaryYearMonth={setSummaryYearMonth}
            salesChannels={salesChannels}
            monthlyChartData={monthlyChartData}
            dailyChartData={dailyChartData}
            customerPeriod={customerPeriod}
            setCustomerPeriod={setCustomerPeriod}
            customerChannel={customerChannel}
            setCustomerChannel={setCustomerChannel}
            customerYearMonth={customerYearMonth}
            setCustomerYearMonth={setCustomerYearMonth}
            customerChartData={customerChartData}
            allYearMonths={allYearMonths}
            productSalesRanking={productSalesRanking}
            dailyRows={dailyRows}
            channelMap={channelMap}
            rebateMap={rebateMap}
            sales={resolvedSales}
            productMap={productMap}
            mgmtBudgets={mgmtBudgets}
            monthlyRows={monthlyRows}
          />
        )}

        {currentTab === "todo" && (
          <TodoTab
            todoForm={todoForm}
            setTodoForm={setTodoForm}
            addTodo={addTodo}
            todos={todos}
            subtasks={subtasks}
            subtaskForms={subtaskForms}
            expandedTaskId={expandedTaskId}
            setExpandedTaskId={setExpandedTaskId}
            getSubtaskForm={getSubtaskForm}
            setSubtaskFormField={setSubtaskFormField}
            addSubtask={addSubtask}
            updateTodo={updateTodo}
            toggleTodoSnooze={toggleTodoSnooze}
            removeTodo={removeTodo}
            updateSubtask={updateSubtask}
            toggleSubtaskSnooze={toggleSubtaskSnooze}
            removeSubtask={removeSubtask}
            moveSubtask={moveSubtask}
            showSnoozed={showSnoozed}
            setShowSnoozed={setShowSnoozed}
            showCompletedTodos={showCompletedTodos}
            setShowCompletedTodos={setShowCompletedTodos}
            todoVisual={todoVisual}
          />
        )}

        {currentTab === "bizplan" && (
          <BizPlanTab
            items={bizPlanItems}
            files={bizPlanFiles}
            addItem={addBizPlanItem}
            updateItem={updateBizPlanItem}
            removeItem={removeBizPlanItem}
            moveItem={moveBizPlanItem}
            addFile={addBizPlanFile}
            removeFile={removeBizPlanFile}
          />
        )}

        {currentTab === "settings" && (
          <SettingsTab
            todoVisual={todoVisual}
            saveTodoVisual={saveTodoVisual}
            todoVisualSaving={todoVisualSaving}
            appIcon={appIcon}
            saveAppIcon={saveAppIcon}
            appIconSaving={appIconSaving}
            onlineShopUrl={onlineShopUrl}
            setOnlineShopUrl={setOnlineShopUrl}
            summaryImages={summaryImages}
            addSummaryImage={addSummaryImage}
            removeSummaryImage={removeSummaryImage}
            productCategories={productCategories}
            addProductCategory={addProductCategory}
            removeProductCategory={removeProductCategory}
          />
        )}

        {currentTab === "master" && (
          <MasterTab
            subTab={masterSubTab}
            setSubTab={setMasterSubTab}
            productDraft={productDraft}
            draftCost={draftCost}
            saveProductDraft={saveProductDraft}
            cancelProductDraft={cancelProductDraft}
            updateDraftField={updateDraftField}
            updateDraftServings={updateDraftServings}
            addDraftIngredientRow={addDraftIngredientRow}
            updateDraftIngredientRow={updateDraftIngredientRow}
            removeDraftIngredientRow={removeDraftIngredientRow}
            addDraftBreakdownRow={addDraftBreakdownRow}
            updateDraftBreakdownRow={updateDraftBreakdownRow}
            removeDraftBreakdownRow={removeDraftBreakdownRow}
            pendingProductSwitch={pendingProductSwitch}
            confirmDiscardAndSwitchProduct={confirmDiscardAndSwitchProduct}
            cancelPendingProductSwitch={cancelPendingProductSwitch}
            requestOpenProduct={requestOpenProduct}
            requestCreateProduct={requestCreateProduct}
            requestCreateBlankProduct={requestCreateBlankProduct}
            productCategories={productCategories}
            kindMode={kindMode}
            setKindMode={setKindMode}
            productQuery={productQuery}
            setProductQuery={setProductQuery}
            comboOpen={comboOpen}
            setComboOpen={setComboOpen}
            comboMatches={comboMatches}
            exactMatchExists={exactMatchExists}
            costRatioDraft={costRatioDraft}
            handleCostRatioChange={handleCostRatioChange}
            setEditingRatio={setEditingRatio}
            rawMaterials={rawMaterials}
            packMaterials={packMaterials}
            materials={materials}
            materialMap={materialMap}
            singleProducts={singleProducts}
            productCosts={productCosts}
            products={products}
            productAliases={productAliases}
            removeProductAlias={removeProductAlias}
            aliasListOpen={aliasListOpen}
            setAliasListOpen={setAliasListOpen}
            sales={sales}
            saleOverrides={saleOverrides}
            removeSaleOverride={removeSaleOverride}
            saleOverrideListOpen={saleOverrideListOpen}
            setSaleOverrideListOpen={setSaleOverrideListOpen}
            packagingExemptions={packagingExemptions}
            togglePackagingExempt={togglePackagingExempt}
            packagingExemptListOpen={packagingExemptListOpen}
            setPackagingExemptListOpen={setPackagingExemptListOpen}
            productListOpen={productListOpen}
            setProductListOpen={setProductListOpen}
            updateProductBasicFields={updateProductBasicFields}
            setProducts={setProducts}
            toggleProductActive={toggleProductActive}
            toggleProductKomechalle={toggleProductKomechalle}
            materialForm={materialForm}
            setMaterialForm={setMaterialForm}
            addMaterial={addMaterial}
            materialListOpen={materialListOpen}
            setMaterialListOpen={setMaterialListOpen}
            updateMaterial={updateMaterial}
            commitMaterialRename={commitMaterialRename}
            removeMaterial={removeMaterial}
            rebateForm={rebateForm}
            setRebateForm={setRebateForm}
            addRebateClient={addRebateClient}
            rebateListOpen={rebateListOpen}
            setRebateListOpen={setRebateListOpen}
            rebateClients={rebateClients}
            updateRebateClient={updateRebateClient}
            removeRebateClient={removeRebateClient}
            expenseRates={expenseRates}
            expenseRateForm={expenseRateForm}
            setExpenseRateForm={setExpenseRateForm}
            addExpenseRate={addExpenseRate}
            removeExpenseRate={removeExpenseRate}
            expenseRateListOpen={expenseRateListOpen}
            setExpenseRateListOpen={setExpenseRateListOpen}
            updateExpenseRate={updateExpenseRate}
            squareSyncFromSquare={squareSyncFromSquare}
            squareSyncConfirmOpen={squareSyncConfirmOpen}
            setSquareSyncConfirmOpen={setSquareSyncConfirmOpen}
            confirmSquareSyncToggle={confirmSquareSyncToggle}
            squareSyncLog={squareSyncLog}
            squareSyncing={squareSyncing}
            baseSyncing={baseSyncing}
            runSyncProductsToBase={runSyncProductsToBase}
            runSyncCatalogFromSquare={runSyncCatalogFromSquare}
            recalcZeroCostRunning={recalcZeroCostRunning}
            recalcZeroCostResult={recalcZeroCostResult}
            runRecalcZeroCostSales={runRecalcZeroCostSales}
          />
        )}
      </div>
    </div>
    </>
  );
}

function SaveIndicator({ state, loadError }) {
  if (loadError) return <span className="text-xs text-red-600 font-medium">{loadError}</span>;
  const label = { idle: "", saving: "保存中…", saved: "保存しました", error: "保存に失敗しました" }[state];
  if (!label) return null;
  const dotColor = { saving: "bg-amber-400 animate-pulse", saved: "bg-emerald-500", error: "bg-red-500" }[state];
  const textColor = state === "error" ? "text-red-600" : "text-stone-400";
  return (
    <span className={`flex items-center gap-1.5 text-xs ${textColor} shrink-0`}>
      <span className={`w-1.5 h-1.5 rounded-full ${dotColor}`} />
      {label}
    </span>
  );
}
