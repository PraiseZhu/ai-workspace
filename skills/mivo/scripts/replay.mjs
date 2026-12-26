import {isDeepStrictEqual as same} from 'node:util';
import {createHash} from 'node:crypto';
import {evaluateMediaPlan} from './media-plan.mjs';
import {evaluateKlingSample} from './kling-sample.mjs';
import {nonempty, record} from './lib/compare.mjs';

// Never echo prompts, filenames, identifiers or tool errors into the report.
function report(differences, action = 'inspect') {
  const recipeOnly = action === 'web-recipe' && differences.every(field => field === 'capability');
  const blocked = differences.length && action !== 'reconcile' && !recipeOnly;
  return {action:blocked ? 'stop' : action, differences, submitted:false};
}

export function comparePlans(expected, observed) {
  const differences = [];
  for (const field of ['model','roles','ratio','count','stop']) {
    const value = expected?.[field];
    const valid = field === 'roles' ? Array.isArray(value) && value.every(nonempty)
      : field === 'count' ? Number.isSafeInteger(value) && value > 0 : nonempty(value);
    if (!valid || !same(value, observed?.[field])) differences.push(field);
  }
  return report(differences);
}

function checkCanvas(plan, canvas, differences) {
  const {before, after, draft, approved} = canvas ?? {};
  if (after?.open !== true || before?.open !== true) differences.push('panel');
  if (!nonempty(before?.scene) || before.scene !== after?.scene) differences.push('scene');
  if (after?.ready !== true) differences.push('upstream');
  if (!nonempty(draft?.id) || draft?.created !== true || plan.refs.some(r => r.id === draft.id)
      || !same(draft?.links, plan.refs) || draft?.primary !== plan.refs[0]?.id) differences.push('draft');
  if (!same(approved, {stage:plan.task, cells:[draft?.id]})
      || !same(after?.preview, approved)) differences.push('preview');
  if (['master','first'].includes(plan.refs[0]?.role)) {
    const {originals, selected} = before ?? {};
    const source = originals?.[selected - 1];
    if (!Number.isSafeInteger(selected) || selected < 1 || !Array.isArray(originals)
        || !same(originals, after?.originals) || selected !== after?.selected
        || source?.id !== plan.refs[0].id || source?.sha256 !== plan.refs[0].sha256
        || originals.some(item => item?.id === draft?.id)) differences.push('selection');
  }
}

function checkRecipe(plan, iris, differences) {
  const images = plan.refs.map(({number:image, role}) => ({
    image, role: role === 'composition' ? 'inspiration' : role === 'style' ? 'style' : null,
  }));
  if (images.some(i => !i.role)) return differences.push('role');
  const options = iris?.options ?? {};
  if (!record(options) || Object.keys(options).some(k => !['iw','sw','sref'].includes(k))) {
    return differences.push('options');
  }
  const recipe = iris.compileMediaRecipe({prompt:plan.text, version:plan.version,
    ratio:plan.ratio, images, ability:iris.ability, ...options});
  if (recipe.schema !== 'media-recipe/v1' || recipe.submitted !== false || !recipe.web?.ok) {
    return differences.push('recipe');
  }
  if (recipe.ok !== true || !same(recipe.differences, [])) differences.push('capability');
  if (recipe.bindings?.length !== images.length) differences.push('bindings');
  images.forEach(({image,role}, i) => {
    const b = recipe.bindings?.[i];
    if (b?.slot !== i || b.image !== image || b.role !== role) differences.push('binding.' + i);
  });
  const settings = recipe.settings;
  if (settings?.ratio !== plan.ratio || settings.version !== plan.version
      || Object.entries(options).some(([k,v]) => !same(settings[k],v))
      || !same(settings, iris.readback)) differences.push('settings');
}

// A replay never grants a reservation. Only the upstream state machine owns that decision.
export function replay({media, canvas, iris, video}) {
  try {
    const check = media.intent.task === 'sample'
      ? evaluateKlingSample({...video, schema:'kling-sample/v1', media})
      : evaluateMediaPlan(media);
    const differences = check.differences.map(d => d.path);
    const {plan,action} = check;
    if (check.differences.some(d => d.path === 'state.status' && d.code === 'reconcile-only')) return report(differences, 'reconcile');
    if (action === 'failed') return report(['upgrade.failed']);
    if (['accepted','upgrading'].includes(action)) return report(differences, 'reconcile');
    if (!plan || ['stop','reconcile'].includes(action)) return report(differences, action);
    if (!media.actual) differences.push('actual');
    if (plan.channel === 'canvas') checkCanvas(plan, canvas, differences);
    if (plan.task === 'concept') checkRecipe(plan, iris, differences);
    return report(differences, action === 'web-recipe' ? action : 'inspect');
  } catch {
    return report(['unreadable']);
  }
}

const byte = n => Number.isInteger(n) && n >= 0 && n <= 255;
function original(image, width, height) {
  return image?.kind === 'original' && image.width === width && image.height === height
    && Array.isArray(image.rgba) && image.rgba.length === width * height * 4
    && Array.from(image.rgba).every(byte);
}

// The private decoder supplies bytes and normalized RGBA from the same original.
export function inspectEdit({plan, master, output, mask, width, height}) {
  const differences = [];
  const source = plan?.refs?.[0];
  if (![width,height].every(n => Number.isSafeInteger(n) && n > 0)
      || !original(master,width,height) || !original(output,width,height)) return report(['original']);
  const [w,h] = String(plan?.ratio).split(':').map(Number);
  if (!(w > 0 && h > 0 && width*h === height*w)) differences.push('ratio');
  if (source?.role !== 'master' || master.id !== source.id || output.role !== 'result'
      || output.master !== source.id || !nonempty(output.id) || output.id === source.id
      || !(master.bytes instanceof Uint8Array) || !master.bytes.length
      || createHash('sha256').update(master.bytes).digest('hex') !== source.sha256) differences.push('master');
  if (plan?.task === 'mask' || mask !== undefined) {
    if (!Array.isArray(mask) || mask.length !== width*height || !mask.includes(true)
        || !mask.includes(false) || !Array.from(mask).every(v => typeof v === 'boolean')) {
      differences.push('mask');
    } else if (output.rgba.some((v,i) => !mask[Math.floor(i/4)] && v !== master.rgba[i])) {
      differences.push('outside');
    }
  }
  return report(differences, 'visual-review');
}
