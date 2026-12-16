import { EXIT_CODES, VsError, resolveDirectorDeviceId } from './paths.mjs';

export const VIDEO_ROLES = Object.freeze({
  director: {
    model_group: 'video-director',
    effort: 'persistent',
    kind: 'session',
    note: '导演 lead（每部片子一个，开在 M4 PRO，另设持久档）',
  },
  story: {
    model_group: 'video-story',
    kind: 'session',
    note: '编剧：故事、剧本、对白、分镜文字',
  },
  art: {
    model_group: 'video-art',
    kind: 'session',
    note: '美术：出图、挑候选、首尾帧、润色超分',
  },
  make: {
    model_group: 'video-make',
    kind: 'session',
    note: '制作：出视频、代码渲染、剪辑合成、配乐',
  },
  qc: {
    model_group: 'video-qc',
    kind: 'worker',
    permission_mode: 'bypassPermissions',
    note: '首位看图验片员（不放导演所用模型家族）',
  },
  'qc-b': {
    model_group: 'video-qc-b',
    kind: 'worker',
    permission_mode: 'bypassPermissions',
    note: '第二位看图验片员（主角脸部特写双人复核）',
  },
  tweak: {
    model_group: 'video-tweak',
    kind: 'session',
    note: '小改：参数调整、单镜头小修、素材打标签',
  },
});

export function assertVideoRoute(modelGroup) {
  const value = String(modelGroup ?? '').trim();
  if (!value.startsWith('video-') || value.startsWith('praise-')) {
    throw new VsError(
      EXIT_CODES.RULE_REJECTED,
      'INVALID_VIDEO_ROUTE',
      `视频工坊只能使用 video-* 路由，禁止使用：${value}`,
      { model_group: value },
    );
  }
  return value;
}

export function buildDispatchTemplate(role, params = {}, opts = {}) {
  const spec = VIDEO_ROLES[role];
  if (!spec) {
    throw new VsError(EXIT_CODES.ERROR, 'UNKNOWN_VIDEO_ROLE', `未知的视频工坊角色：${role}`);
  }
  assertVideoRoute(spec.model_group);

  const codename = params.codename || 'sample-film';
  const mmdd = params.mmdd || '0101';
  const projectPath = params.project_path || '';

  if (role === 'director') {
    const device = resolveDirectorDeviceId(opts);
    return {
      role,
      kind: spec.kind,
      device,
      model_group: spec.model_group,
      effort: 'persistent',
      title: params.title || `lead-${codename}丨${mmdd}`,
      project_path: projectPath,
      message:
        params.message ||
        [
          `视频开工：${params.title || codename}（${codename}）`,
          `设定：${params.setting || '按片子 film.json 与镜头契约执行'}`,
          `用户原话：${params.user_words || ''}`,
        ].join('\n'),
    };
  }

  if (spec.kind === 'worker') {
    return {
      role,
      kind: spec.kind,
      model_group: spec.model_group,
      working_dir: params.working_dir || projectPath,
      permission_mode: spec.permission_mode,
      prompt: params.prompt || `按验片包内 questions.json 完成 ${codename} 的独立看图验片并输出 vision.json`,
    };
  }

  return {
    role,
    kind: spec.kind,
    model_group: spec.model_group,
    title: params.title || `${role}-${codename}丨${mmdd}`,
    project_path: projectPath,
    message:
      params.message ||
      `视频开工：${codename}（角色 ${role}）\n按镜头契约执行；下单前过门禁，做完最后一行写【已收尾】。`,
  };
}

export function buildAllDispatchTemplates(params = {}, opts = {}) {
  const templates = {};
  for (const role of Object.keys(VIDEO_ROLES)) {
    templates[role] = buildDispatchTemplate(role, params, opts);
  }
  return templates;
}
