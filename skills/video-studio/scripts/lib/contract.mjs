import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  findShot,
  readFilm,
  readJsonFile,
  readShots,
  sha256Json,
} from './film.mjs';
import { EXIT_CODES, VsError, resolveSeriesBiblePath } from './paths.mjs';

export function loadBible(filmDir, film, { biblePath, env = process.env, configPath, requireBible = false } = {}) {
  const dir = resolve(filmDir);
  if (biblePath) {
    const abs = resolve(biblePath);
    return { path: abs, data: readJsonFile(abs, '设定卡 bible.json') };
  }
  const localBible = join(dir, 'bible.json');
  if (existsSync(localBible)) {
    return { path: localBible, data: readJsonFile(localBible, '设定卡 bible.json') };
  }
  if (film?.series) {
    let seriesBiblePath = null;
    try {
      seriesBiblePath = resolveSeriesBiblePath(film.series, { env, configPath });
    } catch (error) {
      if (requireBible) throw error;
      return null;
    }
    if (existsSync(seriesBiblePath)) {
      return { path: seriesBiblePath, data: readJsonFile(seriesBiblePath, '系列设定卡 bible.json') };
    }
  }
  if (requireBible) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'REF_NOT_IN_BIBLE',
      '找不到设定卡 bible.json，无法校验参考图白名单',
    );
  }
  return null;
}

function collectShaEntries(list, targetSet) {
  if (!Array.isArray(list)) return;
  for (const entry of list) {
    if (typeof entry === 'string' && /^[0-9a-f]{64}$/i.test(entry.trim())) {
      targetSet.add(entry.trim().toLowerCase());
    } else if (entry && typeof entry === 'object') {
      for (const field of ['sha256', 'ref_sha256', 'hash']) {
        if (typeof entry[field] === 'string' && /^[0-9a-f]{64}$/i.test(entry[field].trim())) {
          targetSet.add(entry[field].trim().toLowerCase());
        }
      }
      collectShaEntries(entry.approved_refs, targetSet);
      collectShaEntries(entry.refs, targetSet);
      collectShaEntries(entry.crops, targetSet);
    }
  }
}

export function extractBibleRefShas(bible) {
  const shas = new Set();
  if (!bible || typeof bible !== 'object') return shas;
  collectShaEntries(bible.approved_refs, shas);
  collectShaEntries(bible.refs, shas);
  collectShaEntries(bible.style_refs, shas);
  if (Array.isArray(bible.characters)) {
    collectShaEntries(bible.characters, shas);
  } else if (bible.characters && typeof bible.characters === 'object') {
    collectShaEntries(Object.values(bible.characters), shas);
  }
  return shas;
}

function normalizeContractItem(raw, fallbackId, defaultKind = 'must', defaultDetector = 'vision') {
  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return null;
    return {
      id: fallbackId,
      kind: defaultKind,
      detector: defaultDetector,
      text,
      question:
        defaultKind === 'never'
          ? `画面是否存在以下禁止项：${text}？`
          : `画面是否满足以下要求：${text}？`,
    };
  }
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || fallbackId).trim();
  const kind = raw.kind === 'never' ? 'never' : 'must';
  const detector = raw.detector === 'program' ? 'program' : 'vision';
  const text = String(raw.text || raw.rule || raw.question || id).trim();
  const question = String(
    raw.question ||
      (kind === 'never' ? `画面是否存在以下禁止项：${text}？` : `画面是否满足以下要求：${text}？`),
  ).trim();
  return { id, kind, detector, text, question };
}

function addItemsFromSource(list, prefix, defaultKind, defaultDetector, itemMap) {
  if (!Array.isArray(list)) return;
  list.forEach((raw, idx) => {
    const item = normalizeContractItem(raw, `${prefix}.${idx + 1}`, defaultKind, defaultDetector);
    if (item) {
      itemMap.set(item.id, item);
    }
  });
}

// 只在设定层展开并列禁止项。先保留全部自定义编号，避免拆项覆盖另一条原规则。
function expandSettingBans(itemMap, shotItems = new Map(), mustKeep = []) {
  const ids = new Set([...itemMap.keys(), ...shotItems.keys()]);
  const items = [...itemMap.values()];
  itemMap.clear();
  for (const item of items) {
    if (item.kind !== 'never' || !item.text.includes('、')) {
      itemMap.set(item.id, item);
      continue;
    }
    const parts = item.text.replace(/。$/, '').split('、')
      .map(part => part.trim().replace(/^禁止[：:]?\s*/, ''));
    if (parts.some(part => !part)) {
      itemMap.set(item.id, item);
      continue;
    }
    parts.forEach((text, index) => {
      let id = `${item.id}.${index + 1}`;
      while (ids.has(id)) id += '.part';
      ids.add(id);
      const part = normalizeContractItem(text, id, 'never', item.detector);
      if (text.includes('额外伙伴') && mustKeep.length) {
        part.question = `本镜必保项原文为「${mustKeep.join('；')}」。仅限其中明确要求保留的角色和伙伴，除此之外，画面是否存在以下禁止项：${text}？未写明伙伴时不豁免，其他镜头的伙伴、新个体或重复出现均算额外伙伴。`;
      }
      itemMap.set(id, { ...part, source: item.id });
    });
  }
}

// 迁入片常在两份文件中重复同一角色。设定卡优先，片子补足缺失的描述和参考图。
function addCharacterDesigns(film, bible, itemMap) {
  const characters = new Map();
  for (const [source, list] of [['bible', bible?.characters], ['film.char', film?.characters]]) {
    if (!Array.isArray(list)) continue;
    for (const [index, char] of list.entries()) {
      const key = char.id || char.name || source + index;
      const entry = characters.get(key) ?? { refs: new Set() };
      entry.name ||= char.name;
      if (!entry.design && typeof char.design === 'string' && char.design.trim()) {
        entry.design = char.design.trim();
        entry.id = source + '.' + key + '.design';
      }
      for (const refs of [char.refs, char.approved_refs]) {
        if (!Array.isArray(refs)) continue;
        for (const ref of refs) {
          const file = ref?.file ?? ref?.path;
          if (typeof file === 'string' && file.trim() && /^[a-f0-9]{64}$/i.test(ref.sha256)) {
            entry.refs.add(file + '（SHA-256 ' + ref.sha256 + '）');
          }
        }
      }
      characters.set(key, entry);
    }
  }
  for (const [key, { name, id, design, refs }] of characters) {
    if (!design) continue;
    const text = (name || key) + '：' + design + (refs.size ? '。参考图：' + [...refs].join('、') : '');
    itemMap.set(id, normalizeContractItem(text, id));
  }
}

// 角色设定条目：来自设定卡（bible.json）和片子级画风、角色铁律，和具体镜头无关。
// 正式验片（buildShotContract → qc pack）和「像本人」考卷（exam pack）都调这一个函数，两边条目逐条相同。
function addCharacterSettingItems(film, bible, itemMap) {
  // 1. Series bible rules / traits
  if (bible) {
    addItemsFromSource(bible.items, 'bible.item', 'must', 'vision', itemMap);
    addItemsFromSource(bible.rules, 'bible.rule', 'must', 'vision', itemMap);
    addItemsFromSource(bible.traits, 'bible.trait', 'must', 'vision', itemMap);
    addItemsFromSource(bible.never, 'bible.never', 'never', 'vision', itemMap);
    if (Array.isArray(bible.characters)) {
      bible.characters.forEach((char, cIdx) => {
        const prefix = `bible.${char.id || `char${cIdx + 1}`}`;
        addItemsFromSource(char.traits, prefix, 'must', 'vision', itemMap);
        addItemsFromSource(char.iron_rules, `${prefix}.rule`, 'must', 'vision', itemMap);
        addItemsFromSource(char.never, `${prefix}.never`, 'never', 'vision', itemMap);
      });
    }
  }

  // 2. Film iron rules
  const ironRules = Array.isArray(film?.style?.iron_rules) ? film.style.iron_rules : [];
  addItemsFromSource(ironRules, 'film.iron_rule', 'must', 'vision', itemMap);
  addItemsFromSource(film?.style?.must, 'film.must', 'must', 'vision', itemMap);
  addItemsFromSource(film?.style?.never, 'film.never', 'never', 'vision', itemMap);

  if (Array.isArray(film?.characters)) {
    film.characters.forEach((char, cIdx) => {
      const prefix = `film.char.${char.id || char.name || cIdx + 1}`;
      addItemsFromSource(char.iron_rules, prefix, 'must', 'vision', itemMap);
    });
  }
  addCharacterDesigns(film, bible, itemMap);
  return ironRules;
}

// 脸部特写镜头多出的一条：五官、脸型与年龄感对照设定卡。
export const FACE_CLOSEUP_ITEM = Object.freeze({
  id: 'face.closeup',
  kind: 'must',
  detector: 'vision',
  text: '主角脸部特写须与设定卡一致并通过双人复核',
  question: '主角脸部特写的五官、脸型与年龄感是否与设定卡逐条一致？',
});

// 「像本人」考卷用的角色设定条目：与这部片子脸部特写镜头的正式验片同源、同顺序（看图类条目 + face.closeup）。
export function buildCharacterSettingItems(filmDir, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const loadedBible = loadBible(dir, film, opts);
  const bible = loadedBible?.data || null;
  const itemMap = new Map();
  addCharacterSettingItems(film, bible, itemMap);
  expandSettingBans(itemMap);
  itemMap.set(FACE_CLOSEUP_ITEM.id, { ...FACE_CLOSEUP_ITEM });
  return {
    film,
    bible_path: loadedBible?.path || null,
    bible_sha256: bible ? sha256Json(bible) : null,
    items: Array.from(itemMap.values()).filter((item) => item.detector === 'vision'),
  };
}

export const SHOT_INTENT_ITEM = Symbol.for('video-studio.shot-intent-item');

function extractIntentionalText(raw) {
  if (typeof raw === 'string') return raw.trim();
  if (!raw || typeof raw !== 'object') return '';
  if (typeof raw.text === 'string' && raw.text.trim()) return raw.text.trim();
  if (typeof raw.reason === 'string' && raw.reason.trim()) return raw.reason.trim();
  return '';
}

function addShotIntentItems(shot, itemMap, { strictIntentIds = false } = {}) {
  const added = [];
  const pushIntentItem = (id, text) => {
    if (itemMap.has(id)) {
      if (strictIntentIds) {
        throw new VsError(
          EXIT_CODES.CHECK_FAILED,
          'CONTRACT_ID_CONFLICT',
          `镜头 ${shot.id} 的分镜意图条目编号 ${id} 与已有契约规则冲突，请调整自定义规则 id`,
          { shot: shot.id, id },
        );
      }
      return;
    }
    const item = {
      id,
      kind: 'must',
      detector: 'vision',
      text,
      question: `画面是否满足以下要求：${text}？`,
    };
    Object.defineProperty(item, SHOT_INTENT_ITEM, { value: true });
    added.push(item);
  };
  if (Array.isArray(shot.intentional)) {
    let seq = 0;
    for (const raw of shot.intentional) {
      const text = extractIntentionalText(raw);
      if (!text) continue;
      seq += 1;
      pushIntentItem(`shot.${shot.id}.intentional.${seq}`, text);
    }
  }
  const mode = String(shot.mode || '').trim().toUpperCase();
  if (mode === 'C' && typeof shot.camera === 'string') {
    const cameraText = shot.camera.trim();
    if (cameraText) {
      pushIntentItem(`shot.${shot.id}.camera`, cameraText);
    }
  }
  return added;
}

export function buildShotContract(filmDir, shotId, opts = {}) {
  const dir = resolve(filmDir);
  const film = readFilm(dir);
  const shots = readShots(dir);
  const shot = findShot(shots, shotId);
  const loadedBible = loadBible(dir, film, opts);
  const bible = loadedBible?.data || null;

  const itemMap = new Map();

  // 1–2. 角色设定条目（设定卡 + 片子级铁律）
  const ironRules = addCharacterSettingItems(film, bible, itemMap);

  // 3. Shot-level rules & derived detectors
  const shotItems = new Map();
  addItemsFromSource(shot.must_keep, `shot.${shot.id}.must`, 'must', 'vision', shotItems);
  // 必保项可能只写名字。引用原文供验片核对，不按称呼猜测谁是伙伴。
  const mustKeep = [...shotItems.values()].filter(item => item.kind === 'must').map(item => item.text);
  addItemsFromSource(shot.never, `shot.${shot.id}.never`, 'never', 'vision', shotItems);
  expandSettingBans(itemMap, shotItems, mustKeep);
  for (const [id, item] of shotItems) itemMap.set(id, item);

  if (shot.hands_visible) {
    itemMap.set('hands.count', {
      id: 'hands.count',
      kind: 'never',
      detector: 'vision',
      text: '不得出现多余、缺失或畸形手指',
      question: '逐只数手指，写出位置和根数；是否存在多余、缺失或畸形手指？',
    });
  }

  if (shot.face_closeup) {
    itemMap.set(FACE_CLOSEUP_ITEM.id, { ...FACE_CLOSEUP_ITEM });
  }

  const props = Array.isArray(shot.props) ? shot.props : [];
  if (props.length > 0) {
    const propsText = props
      .map((p) => (typeof p === 'string' ? p : `${p.name || ''}${p.detail ? `(${p.detail})` : ''}`))
      .filter(Boolean)
      .join('、');
    itemMap.set('props.continuity', {
      id: 'props.continuity',
      kind: 'must',
      detector: 'vision',
      text: `服饰与道具保持连续：${propsText}`,
      question: `画面中的服饰与道具是否与契约列表一致（${propsText}）？`,
    });
  }

  if (shot.targets && (shot.targets.hero_image || shot.targets.avg_luma !== null || shot.targets.warmth_rb !== null)) {
    itemMap.set('ref_stats', {
      id: 'ref_stats',
      kind: 'must',
      detector: 'program',
      text: '平均亮度与冷暖 R/B 比在参考帧容差范围内',
      question: '画面平均亮度与冷暖 R/B 比是否落在参考帧容差内？',
    });
  }

  const requiredChain = Array.isArray(film.required_chain) ? film.required_chain : [];
  if (requiredChain.length > 0) {
    itemMap.set('chain.required', {
      id: 'chain.required',
      kind: 'must',
      detector: 'program',
      text: `必做后期链路完整：${requiredChain.join(' → ')}`,
      question: `输入关键帧是否已完成必做后期链路（${requiredChain.join(' → ')}）？`,
    });
  }

  // Ensure every contract has at least one baseline item if all lists were empty
  if (itemMap.size === 0) {
    itemMap.set('shot.baseline', {
      id: 'shot.baseline',
      kind: 'must',
      detector: 'program',
      text: `镜头 ${shot.id} 规格与片子设定一致`,
      question: `镜头 ${shot.id} 的画幅、帧率与时长是否符合 film.json 与 shots.json？`,
    });
  }

  // 本单上线前已写入的验片记录、契约指纹与返修计次按既有条目集合核验；
  // 新增的分镜意图（intentional、做法 C camera）仅用于新出验片包出题，不使旧记录失效或重置返修计次。
  const fingerprintItems = Array.from(itemMap.values());
  const intentItems = addShotIntentItems(shot, itemMap, { strictIntentIds: opts.strictIntentIds === true });
  const items = [...fingerprintItems, ...intentItems];
  const durationSec = Number(shot.duration_sec || 0);
  const actionBySec =
    typeof shot.action_by_sec === 'number' && Number.isFinite(shot.action_by_sec)
      ? shot.action_by_sec
      : Number((durationSec * 1.25).toFixed(2));

  const payload = {
    schema: 1,
    shot: shot.id,
    mode: shot.mode,
    frames: shot.frames || 'first_last',
    duration_sec: durationSec,
    action_by_sec: actionBySec,
    props,
    targets: shot.targets || null,
    iron_rules: ironRules,
    required_chain: requiredChain,
    bible_sha256: bible ? sha256Json(bible) : null,
    items,
  };

  if (shot.mode === 'C' || Array.isArray(shot.expected_events)) {
    payload.expected_events = Array.isArray(shot.expected_events) ? shot.expected_events : [];
  }

  const contractSha256 = sha256Json({ ...payload, items: fingerprintItems });
  return {
    ...payload,
    contract_sha256: contractSha256,
  };
}
