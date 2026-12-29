// 统一 Agent 对话壳：负责消息、照片、动作回执与确认卡；
// 页面通过 scene 提供当前节点/焦点/摘要，并通过 agentactions 事件静默刷新真实页面状态。
const api = require('../../services/api');
const agentSession = require('../../utils/agent-session');
const agentExecutor = require('../../utils/agent-executor');

const MAX_PHOTOS = 9;
const TIME_GAP = 3 * 60 * 1000;
// 悬浮球尺寸与 .agent-fab 保持一致（px），避免拖动落点与 CSS 尺寸不一致。
const FAB_SIZE_PX = 52;
const FAB_EDGE_GAP_PX = 12;
const FAB_TOP_SAFE_PX = 64;
const FAB_BOTTOM_SAFE_PX = 20;
const FAB_STORAGE_KEY = 'agent_fab_dock_v1';
const FAB_MOVE_THRESHOLD_PX = 6;

function clampNumber(value, min, max) {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function fabWindowInfo() {
  const info = (typeof wx !== 'undefined' && wx.getWindowInfo)
    ? wx.getWindowInfo()
    : ((typeof wx !== 'undefined' && wx.getSystemInfoSync) ? wx.getSystemInfoSync() : {});
  const safeBottomRaw = (info && info.safeAreaInsets && info.safeAreaInsets.bottom) ||
    (info && info.safeArea && info.screenHeight ? info.screenHeight - info.safeArea.bottom : 0);
  return {
    width: Number(info && info.windowWidth) || 375,
    height: Number(info && info.windowHeight) || 667,
    safeBottom: Math.max(0, Number(safeBottomRaw) || 0)
  };
}

function fabInlineStyle(left, top) {
  return `left: ${Math.round(left)}px; top: ${Math.round(top)}px; right: auto; bottom: auto;`;
}
const STATUS_TEXT = {
  waiting: '待执行',
  running: '执行中',
  done: '已执行',
  error: '未执行',
  stale: '状态已变化',
  expired: '已过期',
  cancelled: '已取消'
};

// 诊断卡里排查方案的步骤类型：与后端 diagnose_precheck 的 steps.type 一一对应。
const DIAGNOSIS_STEP_LABELS = {
  ask_owner: '补问车主',
  visual: '原地检查',
  instrument: '仪器检测 · 不拆件',
  road_test: '路试',
  lift: '举升检查',
  teardown: '拆检 · 需车主授权'
};

function normalizeDiagnosis(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const symptomSummary = String(raw.symptomSummary || '').trim();
  const causes = (Array.isArray(raw.causes) ? raw.causes : [])
    .map((cause) => ({
      title: String((cause && cause.title) || '').trim(),
      basis: String((cause && cause.basis) || '').trim(),
      confirm: String((cause && cause.confirm) || '').trim(),
      ruleOut: String((cause && cause.ruleOut) || '').trim()
    }))
    .filter((cause) => cause.title);
  const steps = (Array.isArray(raw.steps) ? raw.steps : [])
    .map((step) => {
      const type = step && DIAGNOSIS_STEP_LABELS[step.type] ? step.type : 'visual';
      return {
        type,
        label: DIAGNOSIS_STEP_LABELS[type],
        text: String((step && step.text) || '').trim(),
        basisState: step && step.basisState || '',
        basisLabel: step && step.basisLabel || ''
      };
    })
    .filter((step) => step.text);
  const missingInfo = String(raw.missingInfo || '').trim();
  if (!symptomSummary && !causes.length && !steps.length) return null;
  return { symptomSummary, causes, steps, missingInfo };
}

function messageId() {
  return 'm_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6);
}

function clock(value) {
  const date = value ? new Date(value) : new Date();
  const pad = (part) => (part < 10 ? '0' + part : String(part));
  return `${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

// 根据当前节点与页面摘要猜测店员下一步想问什么，生成快捷提问（点一下直接发送）。
const OTHER_NODE_PROMPTS = {
  quote: [
    { label: '拟报价草稿', prompt: '根据已查到的预检异常，帮我整理一份报价草稿思路（先别提交，把建议项目和依据列给我确认）。' },
    { label: '查报价问题', prompt: '帮我审视一下当前报价单，站在车主角度指出可能被质疑的地方：有没有缺依据、重复、配件费工时费不清或把检查费单列。' },
    { label: '写拆检费说明', prompt: '帮我看看这份报价里「深度诊断/拆检费」的理由、范围、方法说明该怎么写更清楚规范。' },
    { label: '怎么跟车主说', prompt: '帮我把当前报价里的关键项目用车主听得懂的大白话解释一下，讲清楚为什么要修、不修有什么风险。' }
  ],
  teardown: [
    { label: '拟拆检部位原因', prompt: '根据预检异常和车主诉求，帮我梳理建议拆检的部位和每个部位要查什么（拆检必须走授权）。' },
    { label: '写拆检结论', prompt: '我口述一下拆开后看到的情况，你帮我整理成规范的拆检结论记录，我说完你再调工具。' },
    { label: '拆检费怎么写', prompt: '帮我看看拆检授权里的拆检费理由、检测范围和收费约定该怎么写清楚，避免车主误解。' },
    { label: '还差哪些授权', prompt: '帮我看一下当前工单拆检授权和拆检记录的状态，还差哪些步骤。' }
  ],
  work: [
    { label: '写施工说明', prompt: '我口述一下刚做的施工操作，你帮我整理成规范的施工说明文案（写清做了什么、怎么做、结果如何），我说完你再记录。' },
    { label: '查留证缺口', prompt: '帮我核对当前施工项目的留证缺口：按已确认报价核对施工说明、旧件去向和各类照片还缺什么？' },
    { label: '整理增项说明', prompt: '施工中发现新问题需要增项，帮我理一下增项原因怎么写清楚，以及需要补哪些照片说明。' }
  ],
  quality: [
    { label: '核对质检缺口', prompt: '帮我核对当前竣工检验的完成情况：各检验项和路试情况还差哪些没填？' },
    { label: '写路试结论', prompt: '我告诉你路试时试了什么、车是什么表现，帮我整理成规范的竣工路试结论。' }
  ],
  completion: [
    { label: '核对竣工资料', prompt: '帮我核对一下进入竣工/完工环节还缺哪些必查项或确认项。' }
  ],
  settlement: [
    { label: '核对结算明细', prompt: '帮我核对当前结算金额和报价、已确认项目的对应关系，看有没有不一致的地方。' }
  ],
  handover: [
    { label: '写交车叮嘱', prompt: '根据本单修了什么，帮我列 3–5 条交车时要口头叮嘱车主的用车和保养注意事项。' }
  ],
  delivery: [
    { label: '写交车叮嘱', prompt: '根据本单修了什么，帮我列 3–5 条交车时要口头叮嘱车主的用车和保养注意事项。' }
  ],
  case: [
    { label: '检查案例隐私', prompt: '帮我检查这个维修案例公开内容里有没有泄露车主隐私（车牌、电话、人物、具体时间、整车外观等）。' },
    { label: '润色案例故事', prompt: '把这个案例整理成车主看得懂的故障排查故事（非广告口吻，突出怎么找到问题怎么修好）。' }
  ]
};

const LOCAL_PART_WORDS = [
  '机油压力', '火花塞', '点火线圈', '喷油嘴', '节气门体', '气缸压缩', '正时链条', '正时皮带', '机脚胶', '发动机机脚胶',
  '油底壳', '气门室盖', '冷却液', '节温器', '水泵', '氧传感器', '三元催化', '碳罐电磁阀', '变速箱油', '半轴球笼',
  '下摆臂', '摆臂胶套', '摆臂球头', '球头间隙', '拉杆球头', '轮毂轴承', '减震器', '顶胶', '刹车片', '刹车盘',
  '制动液', '刹车油', '刹车分泵', '轮胎花纹', '四轮定位', '电瓶', '蓄电池', '发电机', '启动机', '保险丝', '继电器',
  '燃油泵', '汽油泵', '空气滤芯', '空调滤芯', '机油滤芯', '燃油压力'
];

function cleanFocusName(name) {
  return String(name || '').replace(/(…|\.\.\.)+$/g, '').trim()
    .replace(/^(检查|查|查看)/, '')
    .replace(/(的检查|检查)$/, '')
    .trim()
    .slice(0, 8);
}

function localKeywordsOf(text, limit = 2) {
  const source = String(text || '');
  const found = [];
  LOCAL_PART_WORDS.slice().sort((a, b) => b.length - a.length).forEach((word) => {
    if (found.length >= limit) return;
    if (source.includes(word) && !found.includes(word)) found.push(word);
  });
  return found.slice(0, limit);
}

function hasPendingSuggestCard(messages) {
  const list = messages || [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (!list[i]) continue;
    const confirmations = (list[i].agent && list[i].agent.confirmations) || [];
    if (confirmations.some((c) => c && c.status === 'waiting' && c.tool === 'add_precheck_suggestions')) return true;
  }
  return false;
}

function quickPromptsOf(scene, messages = [], hasPendingConfirm = false) {
  const s = scene || {};
  const node = s.node || 'precheck';
  const summary = String(s.summary || '');
  const list = Array.isArray(messages) ? messages : [];
  const doneMessages = list.filter((m) => m && m.text && m.status !== 'sending');
  const lastAi = [...doneMessages].reverse().find((m) => m.role !== 'user' && m.text);
  const lastUser = [...doneMessages].reverse().find((m) => m.role === 'user' && m.text);
  const demand = (s.fields && typeof s.fields.demand === 'string')
    ? s.fields.demand.trim()
    : (summary.indexOf('诉求 未填') >= 0 ? '' : '已填');

  // 有对话上下文：本地先从刚聊的内容里秒出过渡追问，随后由 AI 精修替换。
  if (lastAi) {
    const kws = localKeywordsOf(`${lastUser ? lastUser.text : ''} ${lastAi.text}`, 2);
    const kw = kws[0] || '';
    const out = [];
    if (hasPendingConfirm) {
      out.push({
        label: '只加其中一项',
        prompt: '刚才建议的加查项目里我只想先加最关键的一项，帮我看看先加哪个。'
      });
    }
    if (kw) {
      out.push({
        label: `${kw.slice(0, 6)}怎么测`,
        prompt: `针对你刚提到的「${kw}」，在店里具体怎么检查和测量？正常范围和异常表现是什么？`
      });
      out.push({
        label: `怎么确认是${kw.slice(0, 4)}`,
        prompt: `怎么才能确认问题确实出在「${kw}」上？给我简单的排除步骤。`
      });
    }
    if (/路试/.test(lastAi.text)) {
      out.push({ label: '路试怎么跑', prompt: `关于你刚建议的路试，具体跑什么路况、车速多少，路上重点听什么感觉什么？${kw ? `想确认是不是${kw}的问题。` : ''}` });
    }
    if (/拆检|拆开/.test(lastAi.text)) {
      out.push({ label: '能不拆先测吗', prompt: `你刚提到可能拆检${kw ? `「${kw}」` : ''}，拆之前有没有不拆件的办法先测出来？拆检要先办什么授权？` });
    }
    out.push(
      { label: '下一步先查哪个', prompt: '按你刚才说的排查方向，帮我排一下先后顺序：先做哪个不拆件的检查，再做哪步？' },
      { label: '大概要花多少钱', prompt: '先别生成报价单，按你刚才分析的维修方向，帮我估一下大概涉及哪些配件和工时，怎么跟车主解释。' }
    );
    return out.slice(0, 4);
  }

  if (node !== 'precheck') {
    return (OTHER_NODE_PROMPTS[node] || [
      { label: '这单下一步干啥', prompt: '帮我看看当前工单进行到哪一步了，下一步我该做什么、怎么做。' },
      { label: '查这单缺什么', prompt: '帮我核对一下当前环节还有哪些必填信息、必做项目或确认流程没完成。' }
    ]).slice(0, 4);
  }

  const abMatch = summary.match(/异常\s*(\d+)\s*项/);
  const abnormalCount = abMatch ? Number(abMatch[1]) || 0 : 0;
  const doneMatch = summary.match(/必检进度：(\d+)\/(\d+)/);
  const doneCount = doneMatch ? Number(doneMatch[1]) || 0 : 0;
  const totalCount = doneMatch ? Number(doneMatch[2]) || 0 : 0;
  const completed = summary.indexOf('预检已完成') >= 0;
  const focusName = cleanFocusName(s.focusItem);
  const demandWords = localKeywordsOf(demand, 1);
  const demandTopic = demandWords[0] || (demand && demand !== '已填' ? demand.replace(/[，。,.\s].*$/, '').slice(0, 6) : '');

  if (completed) {
    return [
      { label: '整理给车主的话', prompt: '把本单预检发现的问题整理成车主听得懂的口语说明，讲清楚严不严重、为什么要修，先给我看看不用发出去。' },
      { label: '分析异常原因', prompt: '结合预检已经记录下来的异常现象，帮我讲讲可能对应的故障原因和后续维修方向（只分析，不加新检查项）。' },
      { label: '保养与用车建议', prompt: '根据这台车的情况，帮我列几条交车时给车主的保养和用车建议，口语化不要广告词。' }
    ];
  }

  const candidates = [];
  if (!demand) {
    candidates.push({ label: '怎么问车主症状', prompt: '车主诉求还没写清楚，教我用三句大白话问清车主具体是什么故障现象、什么时候出现、什么条件下最明显。' });
  } else if (demandTopic) {
    candidates.push({ label: `${demandTopic.slice(0, 5)}怎么查`, prompt: `车主诉求是「${demand}」，结合目前的预检进度，帮我列出最该先查的几项（优先不拆件的），说清先查哪个。` });
  }
  if (focusName) {
    candidates.push({
      label: focusName.length <= 6 ? `${focusName}怎么查` : '当前这项怎么查',
      prompt: `我现在准备查「${focusName}」这一项，告诉我具体操作手法、重点看或听什么，以及出现什么现象算异常。`
    });
  }
  if (abnormalCount > 0) {
    candidates.push({ label: '异常要紧吗', prompt: '目前预检记了异常，帮我结合车主诉求讲讲这些异常哪个最要紧、可能是什么原因，下一步怎么确认。' });
  }
  if (demand) {
    candidates.push({ label: '可能什么原因', prompt: `车主来修「${demand}」，根据目前已填的检查情况，帮我分析最可能的故障原因和排查方向。` });
  }
  candidates.push(
    { label: '要路试还是拆检', prompt: '根据现在的症状和已查结果，需不需要做路试、上仪器检测（不拆件）还是拆检？帮我判断并说明理由。' },
    { label: '核对预检缺口', prompt: '帮我核对一下当前预检进度：必检项、异常部位、处理结论和原因说明还差哪些没完成？' },
    { label: '先查哪几项', prompt: '帮我看看现在预检做到这一步，最该先查哪几项（优先不拆件、不用仪器的），告诉我为什么。' }
  );
  if (totalCount > 0 && doneCount >= totalCount) {
    candidates.push({ label: '可以结束预检吗', prompt: '帮我看看现在的预检结果能不能收尾进入下一步报价，还有没有什么容易漏查的隐患。' });
  }

  const seen = {};
  const result = [];
  for (let i = 0; i < candidates.length && result.length < 4; i += 1) {
    if (seen[candidates[i].label]) continue;
    seen[candidates[i].label] = true;
    result.push(candidates[i]);
  }
  return result;
}

function chatSub(node) {
  return `${agentExecutor.nodeLabel(node)} · 发照片或写一句话`;
}

function withTime(messages) {
  let previous = 0;
  return (messages || []).map((message) => {
    const at = new Date(message.createdAt || Date.now()).getTime() || Date.now();
    const showTime = !previous || at - previous >= TIME_GAP;
    previous = at;
    return Object.assign({}, message, { time: clock(message.createdAt), showTime });
  });
}

function missingText(action) {
  const list = Array.isArray(action.missing) ? action.missing : [];
  return list.length ? list.join('、') : '';
}

function ownerLinkOf(raw) {
  const link = raw && typeof raw === 'object' ? raw : null;
  if (!link || !String(link.path || '').trim()) return null;
  return {
    scope: link.scope || '',
    path: String(link.path),
    expiresIn: Number(link.expiresIn) || 0
  };
}

function normalizeAction(raw) {
  const action = raw && typeof raw === 'object' ? raw : {};
  return {
    tool: action.tool || '',
    title: action.title || '',
    node: action.node || '',
    nodeLabel: agentExecutor.nodeLabel(action.node),
    readOnly: !!action.readOnly,
    ok: !!action.ok,
    receipt: action.receipt || '',
    error: action.error || '',
    cues: Array.isArray(action.cues) ? action.cues : [],
    missingText: missingText(action),
    ownerLink: ownerLinkOf(action.ownerLink || (action.data && action.data.ownerLink)),
    ownerLinkCopied: false,
    undo: action.undo && action.undo.token ? { token: action.undo.token, title: action.undo.title || '' } : null,
    undoDone: !!action.undoDone,
    undoBusy: false,
    undoReceipt: '',
    undoError: ''
  };
}

function statusOf(raw) {
  if (raw && ['waiting', 'running', 'done', 'error', 'stale', 'expired', 'cancelled'].includes(raw.status)) return raw.status;
  if (raw && raw.ok === true) return 'done';
  if (raw && raw.stale) return 'stale';
  if (raw && raw.error) return 'error';
  return 'waiting';
}

function settledStatusOf(item) {
  const status = statusOf(item);
  const expiresAt = Number(item && item.expiresAt) || 0;
  if (status === 'waiting' && expiresAt && expiresAt <= Date.now()) return 'expired';
  return status;
}

function normalizeConfirmation(raw) {
  const item = raw && typeof raw === 'object' ? raw : {};
  const status = settledStatusOf(item);
  return {
    tool: item.tool || '',
    title: item.title || '需要确认',
    node: item.node || '',
    nodeLabel: agentExecutor.nodeLabel(item.node),
    preview: item.preview || item.title || '',
    token: status === 'waiting' ? (item.token || '') : '',
    status,
    statusText: STATUS_TEXT[status] || '',
    busy: false,
    receipt: item.receipt || '',
    error: item.error || '',
    ownerLink: ownerLinkOf(item.ownerLink || (item.data && item.data.ownerLink)),
    ownerLinkCopied: false
  };
}

function agentViewOf(agent) {
  if (!agent || typeof agent !== 'object') return null;
  const actions = (Array.isArray(agent.actions) ? agent.actions : [])
    .filter((action) => action && !action.readOnly && !action.pendingConfirmation)
    .map(normalizeAction);
  const confirmations = (Array.isArray(agent.confirmations) ? agent.confirmations : []).map(normalizeConfirmation);
  const diagnosis = normalizeDiagnosis(agent.diagnosis);
  if (!actions.length && !confirmations.length && !diagnosis) return null;
  return { actions, confirmations, diagnosis };
}

function toViewMessage(raw) {
  const source = raw || {};
  return {
    id: source.id || messageId(),
    role: source.role === 'ai' ? 'ai' : 'user',
    status: source.status || 'done',
    text: source.text || '',
    photos: Array.isArray(source.photos) ? source.photos : [],
    notice: source.notice || '',
    agent: agentViewOf(source.agent),
    createdAt: source.createdAt || Date.now()
  };
}

Component({
  properties: {
    orderId: {
      type: String,
      value: ''
    },
    fabBottom: { type: String, value: '' },
    // 页面当前状态：node=停在哪个节点，focusItem/focusField=当前焦点，summary=页面摘要，ready=页面数据是否已就绪。
    scene: {
      type: Object,
      value: { node: 'precheck', ready: false },
      observer(next) {
        if (!this._attached) return;
        this.onSceneChange(next || {});
      }
    }
  },

  data: {
    open: false,
    fabStyle: '',
    fabDragging: false,
    maxPhotos: MAX_PHOTOS,
    nodeLabel: '预检',
    headSub: '',
    quickPrompts: [],
    messages: [],
    attachments: [],
    text: '',
    sending: false,
    queued: false,
    loading: false,
    loadError: false,
    scrollIntoView: '',
    historyOpen: false,
    viewingHistory: false,
    threads: [],
    threadsLoading: false,
    threadsError: false,
    historyNode: '',
    historyLabel: '',
    historyLoading: false,
    historyError: false,
    historyMessages: [],
    historyScrollIntoView: ''
  },

  lifetimes: {
    attached() {
      this._attached = true;
      this._unloaded = false;
      this.restoreFabPosition();
      const scene = this.data.scene || {};
      const node = scene.node || 'precheck';
      const session = agentSession.read(this.data.orderId);
      this.setData({
        // 进入新页面时弹层始终默认收起，只由店员主动点击悬浮「AI」按钮打开，绝不自动盖住详情页。
        // 未发送的草稿文字仍保留，方便跨页面继续输入。
        open: false,
        text: session.text || '',
        nodeLabel: agentExecutor.nodeLabel(node),
        headSub: chatSub(node)
      });
      this._lastNode = node;
      this.refreshQuickPrompts();
      if (this.data.orderId) this.loadMessages();
    },
    detached() {
      this._attached = false;
      this._unloaded = true;
      if (this._fabTapTimer) {
        clearTimeout(this._fabTapTimer);
        this._fabTapTimer = null;
      }
    }
  },

  methods: {
    // 悬浮球默认保持页面 CSS（右下、避开底栏）；只有拖动过或本地有记忆位置时才写内联 left/top。
    fabDefaultPosition(win) {
      const match = /(\d+(?:\.\d+)?)px/.exec(this.data.fabBottom || '');
      const bottomPx = (match ? Number(match[1]) : 124) + win.safeBottom;
      const top = clampNumber(win.height - bottomPx - FAB_SIZE_PX, FAB_TOP_SAFE_PX, win.height - FAB_BOTTOM_SAFE_PX - FAB_SIZE_PX);
      return { left: win.width - 16 - FAB_SIZE_PX, top };
    },

    restoreFabPosition() {
      let saved = null;
      try {
        saved = wx.getStorageSync(FAB_STORAGE_KEY);
      } catch (err) {
        saved = null;
      }
      if (!saved || typeof saved !== 'object' || typeof saved.topRatio !== 'number' || !Number.isFinite(saved.topRatio)) return;
      const win = fabWindowInfo();
      const left = saved.side === 'left' ? FAB_EDGE_GAP_PX : (win.width - FAB_SIZE_PX - FAB_EDGE_GAP_PX);
      const top = clampNumber(Math.round(saved.topRatio * win.height), FAB_TOP_SAFE_PX, win.height - FAB_BOTTOM_SAFE_PX - FAB_SIZE_PX);
      this._fabPos = { left, top };
      this.setData({ fabStyle: fabInlineStyle(left, top) });
    },

    onFabTouchStart(event) {
      if (this.data.open) return;
      const touch = event && event.touches && event.touches[0];
      if (!touch) return;
      const win = fabWindowInfo();
      const origin = this._fabPos || this.fabDefaultPosition(win);
      this._fabTouch = {
        startX: Number(touch.clientX) || 0,
        startY: Number(touch.clientY) || 0,
        originLeft: origin.left,
        originTop: origin.top,
        lastLeft: origin.left,
        lastTop: origin.top,
        moved: false
      };
    },

    onFabTouchMove(event) {
      const drag = this._fabTouch;
      const touch = event && event.touches && event.touches[0];
      if (!drag || !touch || this.data.open) return;
      const dx = (Number(touch.clientX) || 0) - drag.startX;
      const dy = (Number(touch.clientY) || 0) - drag.startY;
      if (!drag.moved && Math.sqrt(dx * dx + dy * dy) < FAB_MOVE_THRESHOLD_PX) return;
      const win = fabWindowInfo();
      const left = clampNumber(drag.originLeft + dx, 4, win.width - FAB_SIZE_PX - 4);
      const top = clampNumber(drag.originTop + dy, FAB_TOP_SAFE_PX, win.height - FAB_BOTTOM_SAFE_PX - FAB_SIZE_PX);
      drag.moved = true;
      drag.lastLeft = left;
      drag.lastTop = top;
      this._fabPos = { left, top };
      this.setData({ fabDragging: true, fabStyle: fabInlineStyle(left, top) });
    },

    onFabTouchEnd() {
      const drag = this._fabTouch;
      this._fabTouch = null;
      if (!drag || !drag.moved) return;
      // 拖动松手后紧跟的 tap 不触发打开弹窗；正常点按仍走 onFabTap -> open()。
      this._suppressFabTap = true;
      if (this._fabTapTimer) clearTimeout(this._fabTapTimer);
      this._fabTapTimer = setTimeout(() => {
        this._suppressFabTap = false;
        this._fabTapTimer = null;
      }, 350);
      const win = fabWindowInfo();
      const side = (drag.lastLeft + FAB_SIZE_PX / 2) < (win.width / 2) ? 'left' : 'right';
      const left = side === 'left' ? FAB_EDGE_GAP_PX : (win.width - FAB_SIZE_PX - FAB_EDGE_GAP_PX);
      const top = clampNumber(drag.lastTop, FAB_TOP_SAFE_PX, win.height - FAB_BOTTOM_SAFE_PX - FAB_SIZE_PX);
      this._fabPos = { left, top };
      try {
        wx.setStorageSync(FAB_STORAGE_KEY, { side, topRatio: Number((top / win.height).toFixed(4)) });
      } catch (err) { /* 本地存储失败不影响本次位置 */ }
      this.setData({ fabDragging: false, fabStyle: fabInlineStyle(left, top) });
    },

    onFabTap() {
      if (this._suppressFabTap) {
        this._suppressFabTap = false;
        return;
      }
      this.open();
    },

    refreshQuickPrompts() {
      // AI 已为当前对话内容生成过快捷提问时，不被本地快照盖回；对话推进或页面状态变化时才刷新本地过渡。
      if (this._aiPromptKey && this._aiPromptKey === this._dialogKey()) return;
      const next = quickPromptsOf(this.data.scene, this.data.messages, hasPendingSuggestCard(this.data.messages));
      if (JSON.stringify(next) !== JSON.stringify(this.data.quickPrompts || [])) {
        this.setData({ quickPrompts: next });
      }
    },

    _dialogKey() {
      const msgs = (this.data.messages || []).filter((m) => m && m.text && m.status !== 'sending').slice(-6);
      const scene = this.data.scene || {};
      return [
        scene.node || '',
        scene.summary || '',
        hasPendingSuggestCard(this.data.messages) ? '1' : '0',
        msgs.map((m) => `${m.role}:${String(m.text).length}:${String(m.text).slice(0, 30)}`).join('|')
      ].join('#');
    },

    _fetchQuickPrompts() {
      if (!this.data.open || !this.data.orderId) return;
      const dialogKey = this._dialogKey();
      if (this._aiPromptKey === dialogKey && (this.data.quickPrompts || []).length >= 2) return;
      const seq = (this._quickPromptSeq || 0) + 1;
      this._quickPromptSeq = seq;
      const scene = this.data.scene || {};
      const msgs = (this.data.messages || [])
        .filter((m) => m && m.text && m.status !== 'sending')
        .slice(-6)
        .map((m) => ({ role: m.role === 'user' ? 'user' : 'ai', text: String(m.text).slice(0, 500) }));
      api.agentQuickPrompts(this.data.orderId, {
        node: scene.node || 'precheck',
        page: {
          node: scene.node || 'precheck',
          focusItem: scene.focusItem || '',
          focusField: scene.focusField || '',
          summary: scene.summary || '',
          demand: (scene.fields && scene.fields.demand) || ''
        },
        messages: msgs,
        hasPendingConfirm: hasPendingSuggestCard(this.data.messages)
      }).then((res) => {
        if (this._unloaded || !this.data.open || seq !== this._quickPromptSeq) return;
        if (this._dialogKey() !== dialogKey) {
          // 等待期间对话又推进了，重新拉最新一轮
          this._fetchQuickPrompts();
          return;
        }
        const items = (res && Array.isArray(res.items)) ? res.items.filter((it) => it && it.label && it.prompt) : [];
        if (items.length < 2) return;
        this._aiPromptKey = dialogKey;
        this.setData({ quickPrompts: items.slice(0, 4) });
      }).catch(() => {});
    },

    onQuickPrompt(event) {
      if (this.data.historyOpen) return;
      if (this.data.sending) {
        wx.showToast({ title: '上一条还在回复，请稍等', icon: 'none' });
        return;
      }
      const prompt = String(((event && event.currentTarget && event.currentTarget.dataset) || {}).prompt || '').trim();
      if (!prompt) return;
      this.setData({ text: prompt }, () => this.send());
    },

    onSceneChange(next) {
      const target = next && typeof next === 'object' ? next : {};
      const node = target.node || 'precheck';
      const changed = node !== this._lastNode;
      this._lastNode = node;
      // 严禁在 scene 的 observer 里 setData({ scene })：回写同名 property 会再次触发 observer 形成死循环卡死页面。
      this.setData({
        nodeLabel: agentExecutor.nodeLabel(node),
        headSub: this.data.historyOpen ? this.data.headSub : chatSub(node)
      });
      this.refreshQuickPrompts();
      if (changed && !this.data.historyOpen) this.loadMessages();
    },

    open() {
      agentSession.patch(this.data.orderId, { open: true, text: this.data.text || '' });
      this.setData({ open: true });
      this.refreshQuickPrompts();
      this.triggerEvent('open');
      // 先等历史对话加载回来，再按「真实对话记录 + 当前页面状态」生成一次猜你想问，避免拉到旧列表后又重拉。
      Promise.resolve(this.loadMessages()).then(() => {
        if (this._unloaded || !this.data.open) return;
        this.refreshQuickPrompts();
        this._fetchQuickPrompts();
      });
    },

    close() {
      agentSession.patch(this.data.orderId, { open: false, text: this.data.text || '' });
      this.setData({ open: false });
    },

    toggleHistory() {
      if (this.data.historyOpen) {
        this.exitHistory();
        return;
      }
      this.setData({
        historyOpen: true,
        viewingHistory: false,
        headSub: '各节点的对话记录',
        threads: [],
        threadsError: false,
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyScrollIntoView: ''
      });
      this.loadThreads();
    },

    loadThreads() {
      if (!this.data.orderId) {
        this.setData({ threads: [], threadsLoading: false, threadsError: true });
        return;
      }
      const seq = (this._threadSeq || 0) + 1;
      this._threadSeq = seq;
      this.setData({ threadsLoading: true, threadsError: false });
      api.assistantThreads(this.data.orderId).then((result) => {
        if (this._threadSeq !== seq) return;
        const threads = (((result || {}).threads) || [])
          .filter((row) => row && row.node)
          .map((row) => {
            const count = Number(row.count) || 0;
            return {
              node: row.node,
              label: row.label || agentExecutor.nodeLabel(row.node),
              metaText: count ? `${count} 条对话` : '暂无对话'
            };
          });
        this.setData({ threads, threadsLoading: false });
      }).catch(() => {
        if (this._threadSeq !== seq) return;
        this.setData({ threadsLoading: false, threadsError: true });
      });
    },

    openThread(event) {
      const dataset = event.currentTarget.dataset || {};
      const node = dataset.node || '';
      if (!node) return;
      const current = (this.data.scene || {}).node || 'precheck';
      if (node === current) {
        this.exitHistory();
        return;
      }
      const label = agentExecutor.nodeLabel(node);
      this.setData({
        viewingHistory: true,
        headSub: `${label} · 对话记录`,
        historyNode: node,
        historyLabel: label,
        historyMessages: [],
        historyError: false,
        historyScrollIntoView: ''
      });
      this.loadThread(node);
    },

    loadThread(node) {
      if (!this.data.orderId || !node) {
        this.setData({ historyLoading: false, historyError: true });
        return;
      }
      const seq = (this._historySeq || 0) + 1;
      this._historySeq = seq;
      this.setData({ historyLoading: true, historyError: false });
      api.assistantMessages(this.data.orderId, node).then((result) => {
        if (this._historySeq !== seq || this.data.historyNode !== node) return;
        const messages = withTime((((result || {}).messages) || []).map(toViewMessage));
        this.setData({
          historyMessages: messages,
          historyLoading: false,
          historyScrollIntoView: messages.length ? 'msg-' + messages[messages.length - 1].id : ''
        });
      }).catch(() => {
        if (this._historySeq !== seq) return;
        this.setData({ historyLoading: false, historyError: true });
      });
    },

    retryThread() {
      if (this.data.historyNode) this.loadThread(this.data.historyNode);
    },

    backToThreads() {
      this._historySeq = (this._historySeq || 0) + 1;
      this.setData({
        viewingHistory: false,
        headSub: '各节点的对话记录',
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyLoading: false,
        historyError: false,
        historyScrollIntoView: ''
      });
    },

    exitHistory() {
      this._historySeq = (this._historySeq || 0) + 1;
      const node = (this.data.scene || {}).node || 'precheck';
      this.setData({
        historyOpen: false,
        viewingHistory: false,
        headSub: chatSub(node),
        threads: [],
        threadsLoading: false,
        threadsError: false,
        historyNode: '',
        historyLabel: '',
        historyMessages: [],
        historyLoading: false,
        historyError: false,
        historyScrollIntoView: ''
      });
    },

    loadMessages() {
      if (!this.data.orderId || this.data.sending) return Promise.resolve();
      const node = (this.data.scene || {}).node || 'precheck';
      const seq = (this._loadSeq || 0) + 1;
      this._loadSeq = seq;
      this.setData({ loading: true, loadError: false });
      return api.assistantMessages(this.data.orderId, node).then((result) => {
        if (this._loadSeq !== seq || this._unloaded) return;
        const messages = withTime((((result || {}).messages) || []).map(toViewMessage));
        this.setData({
          messages,
          loading: false,
          scrollIntoView: messages.length ? 'msg-' + messages[messages.length - 1].id : ''
        });
        this.triggerEvent('loaded', { messages });
        this.refreshQuickPrompts();
      }).catch(() => {
        if (this._loadSeq !== seq || this._unloaded) return;
        this.setData({ loading: false, loadError: true });
      });
    },

    choosePhotos() {
      const remain = MAX_PHOTOS - this.data.attachments.length;
      if (remain <= 0) {
        wx.showToast({ title: `一次最多 ${MAX_PHOTOS} 张，先删一张再添加`, icon: 'none' });
        return;
      }
      wx.chooseMedia({
        count: remain,
        mediaType: ['image'],
        sourceType: ['camera', 'album'],
        sizeType: ['compressed'],
        success: (res) => {
          (res.tempFiles || []).forEach((file) => this.addAttachment(file.tempFilePath));
        }
      });
    },

    addAttachment(tempFilePath) {
      const attachment = {
        id: 'at_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
        localPath: tempFilePath,
        previewUrl: tempFilePath,
        url: '',
        uploading: true,
        uploadError: false
      };
      this.setData({ attachments: this.data.attachments.concat([attachment]) });
      this.uploadAttachment(attachment.id, tempFilePath);
    },

    uploadAttachment(id, filePath) {
      api.uploadImage(filePath, 'inspection').then((uploaded) => {
        this.patchAttachment(id, {
          url: uploaded.url,
          previewUrl: uploaded.previewUrl || uploaded.url,
          uploading: false,
          uploadError: false
        });
      }).catch(() => {
        this.patchAttachment(id, { uploading: false, uploadError: true });
      }).then(() => {
        this.flushQueue();
      });
    },

    patchAttachment(id, patch) {
      const index = this.data.attachments.findIndex((item) => item.id === id);
      if (index < 0) return;
      const next = {};
      Object.keys(patch).forEach((key) => { next[`attachments[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    retryAttachment(event) {
      const attachment = this.data.attachments[Number(event.currentTarget.dataset.index)];
      if (!attachment || attachment.uploading) return;
      this.patchAttachment(attachment.id, { uploading: true, uploadError: false });
      this.uploadAttachment(attachment.id, attachment.localPath);
    },

    removeAttachment(event) {
      const attachments = this.data.attachments.slice();
      attachments.splice(Number(event.currentTarget.dataset.index), 1);
      this.setData({ attachments });
      this.flushQueue();
    },

    flushQueue() {
      if (!this.data.queued || this.data.sending) return;
      if (this.data.attachments.some((item) => item.uploading)) return;
      this.setData({ queued: false });
      this.send();
    },

    onTextInput(event) {
      const text = event.detail.value;
      this.setData({ text });
      agentSession.setText(this.data.orderId, text);
    },

    send() {
      if (this.data.sending) return;
      const attachments = this.data.attachments;
      const text = String(this.data.text || '').trim();
      if (!attachments.length && !text) {
        wx.showToast({ title: '请先选择照片或输入文字', icon: 'none' });
        return;
      }
      if (attachments.some((item) => item.uploading)) {
        if (!this.data.queued) this.setData({ queued: true });
        return;
      }
      const ready = attachments.filter((item) => item.url && !item.uploadError);
      if (attachments.length && !ready.length) {
        wx.showToast({ title: '照片上传失败，请重试', icon: 'none' });
        return;
      }

      const photos = ready.map((item) => ({ url: item.url, previewUrl: item.previewUrl }));
      const scene = this.data.scene || {};
      const node = scene.node || 'precheck';
      const pagePayload = {
        node,
        focusItem: scene.focusItem || '',
        focusField: scene.focusField || '',
        summary: scene.summary || ''
      };
      if (scene.fields && typeof scene.fields === 'object') pagePayload.fields = scene.fields;
      const userMessage = toViewMessage({ id: messageId(), role: 'user', text, photos });
      const aiMessageId = messageId();
      const aiMessage = toViewMessage({ id: aiMessageId, role: 'ai', status: 'sending', text: '' });
      agentSession.patch(this.data.orderId, { open: true, text: '' });
      this.setData({
        messages: withTime(this.data.messages.concat([userMessage, aiMessage])),
        attachments: [],
        text: '',
        sending: true,
        queued: false,
        scrollIntoView: 'msg-' + aiMessageId
      });

      api.agentRun(this.data.orderId, {
        node,
        text,
        images: photos.map((photo) => ({ url: photo.url })),
        page: pagePayload,
        userMessageId: userMessage.id,
        replyMessageId: aiMessageId
      }).then((result) => {
        this.finishMessage(aiMessageId, result, node);
      }).catch((error) => {
        this.updateMessage(aiMessageId, {
          status: 'error',
          text: (error && error.message) || 'AI 暂不可用，请手工填写'
        });
      }).then(() => {
        if (this._unloaded) return;
        this.setData({ sending: false });
      });
    },

    finishMessage(id, result, node) {
      const view = result || {};
      if (!view.aiUsed) {
        this.updateMessage(id, { status: 'error', text: view.notice || 'AI 暂不可用，请手工填写' });
        return;
      }
      this.updateMessage(id, {
        status: 'done',
        text: view.reply || '',
        agent: agentViewOf(view)
      });
      const results = (Array.isArray(view.actions) ? view.actions : [])
        .filter((action) => action && !action.readOnly && !action.pendingConfirmation)
        .map((action) => ({
          tool: action.tool,
          title: action.title,
          node: action.node || node,
          ok: !!action.ok,
          receipt: action.receipt || '',
          error: action.error || '',
          cues: Array.isArray(action.cues) ? action.cues : [],
          data: action.data && typeof action.data === 'object' ? action.data : {},
          missing: Array.isArray(action.missing) ? action.missing : []
        }));
      this.triggerEvent('agentactions', {
        results,
        changed: !!view.changed,
        source: 'send',
        replyMessageId: id
      });
      // 一轮问答结束：先按刚聊的关键词秒出过渡追问，再由 AI 按最新对话上下文重新生成替换。
      this._aiPromptKey = '';
      this.refreshQuickPrompts();
      this._fetchQuickPrompts();
    },

    updateMessage(id, patch) {
      const index = this.data.messages.findIndex((message) => message.id === id);
      if (index < 0) return;
      const next = { scrollIntoView: 'msg-' + id };
      Object.keys(patch).forEach((key) => { next[`messages[${index}].${key}`] = patch[key]; });
      this.setData(next);
    },

    patchConfirmation(messageId, index, patch) {
      const messageIndex = this.data.messages.findIndex((message) => message.id === messageId);
      if (messageIndex < 0) return;
      const next = {};
      Object.keys(patch).forEach((key) => {
        next[`messages[${messageIndex}].agent.confirmations[${index}].${key}`] = patch[key];
      });
      this.setData(next);
    },

    undoAction(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const actions = this.data.messages[messageIndex].agent.actions || [];
      const index = Number(dataset.index);
      const action = actions[index];
      if (!action || !action.undo || !action.undo.token || action.undoBusy) return;
      const token = action.undo.token;
      this.setData({ [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: true });
      api.agentUndo(this.data.orderId, token).then((result) => {
        const view = result || {};
        this.setData({
          [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: false,
          [`messages[${messageIndex}].agent.actions[${index}].undoDone`]: true,
          [`messages[${messageIndex}].agent.actions[${index}].undo.token`]: '',
          [`messages[${messageIndex}].agent.actions[${index}].undoReceipt`]: view.receipt || '已撤回',
          [`messages[${messageIndex}].agent.actions[${index}].undoError`]: '',
          [`messages[${messageIndex}].agent.actions[${index}].error`]: ''
        });
        this.triggerEvent('agentactions', {
          results: [{
            tool: 'undo',
            title: (action.undo && action.undo.title) || '撤回修改',
            node: action.node || '',
            ok: true,
            receipt: view.receipt || '',
            error: '',
            cues: Array.isArray(view.cues) ? view.cues : [],
            data: view.data || {}
          }],
          changed: true,
          source: 'undo'
        });
      }).catch((error) => {
        const message = (error && error.message) || '撤回失败';
        this.setData({
          [`messages[${messageIndex}].agent.actions[${index}].undoBusy`]: false,
          [`messages[${messageIndex}].agent.actions[${index}].undoDone`]: true,
          [`messages[${messageIndex}].agent.actions[${index}].undoError`]: message
        });
        wx.showToast({ title: message, icon: 'none' });
      });
    },

    confirmAction(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const confirmations = this.data.messages[messageIndex].agent.confirmations || [];
      const index = Number(dataset.index);
      const confirmation = confirmations[index];
      if (!confirmation || confirmation.status !== 'waiting' || confirmation.busy) return;
      const node = (this.data.scene || {}).node || 'precheck';
      this.patchConfirmation(dataset.messageId, index, { busy: true });
      api.agentConfirm(this.data.orderId, confirmation.token).then((result) => {
        const view = result || {};
        const confirmPatch = {
          busy: false,
          status: view.ok ? 'done' : 'error',
          statusText: view.ok ? STATUS_TEXT.done : STATUS_TEXT.error,
          token: '',
          receipt: view.receipt || '',
          error: view.error || ''
        };
        const ownerLink = ownerLinkOf(view.data && view.data.ownerLink);
        if (ownerLink) {
          confirmPatch.ownerLink = ownerLink;
          confirmPatch.ownerLinkCopied = false;
        }
        this.patchConfirmation(dataset.messageId, index, confirmPatch);
        this.triggerEvent('agentactions', {
          results: [{
            tool: confirmation.tool,
            title: confirmation.title,
            node: confirmation.node || node,
            ok: !!view.ok,
            receipt: view.receipt || '',
            error: view.error || '',
            cues: Array.isArray(view.cues) ? view.cues : [],
            data: view.data && typeof view.data === 'object' ? view.data : {}
          }],
          changed: !!view.ok,
          source: 'confirm'
        });
        this._aiPromptKey = '';
        this.refreshQuickPrompts();
        this._fetchQuickPrompts();
      }).catch((error) => {
        this.patchConfirmation(dataset.messageId, index, {
          busy: false,
          status: 'error',
          statusText: STATUS_TEXT.error,
          error: (error && error.message) || '操作失败'
        });
        wx.showToast({ title: (error && error.message) || '操作失败', icon: 'none' });
      });
    },

    cancelConfirm(event) {
      const dataset = event.currentTarget.dataset || {};
      this.patchConfirmation(dataset.messageId, Number(dataset.index), {
        status: 'cancelled',
        statusText: STATUS_TEXT.cancelled,
        token: ''
      });
    },

    copyOwnerLink(event) {
      const dataset = event.currentTarget.dataset || {};
      const messageIndex = this.data.messages.findIndex((message) => message.id === dataset.messageId);
      if (messageIndex < 0) return;
      const kind = ['actions', 'confirmations'].includes(dataset.kind) ? dataset.kind : 'actions';
      const list = ((this.data.messages[messageIndex] || {}).agent || {})[kind] || [];
      const index = Number(dataset.index);
      const item = list[index];
      const path = item && item.ownerLink && item.ownerLink.path;
      if (!path) return;
      wx.setClipboardData({
        data: path,
        success: () => {
          this.setData({ [`messages[${messageIndex}].agent.${kind}[${index}].ownerLinkCopied`]: true });
          wx.showToast({ title: '车主链接路径已复制', icon: 'none' });
        }
      });
    }
  }
});
