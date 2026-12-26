// The caller owns a single durable slot per intent, shared by every channel.
export function decide({state, receipt, actual}, plan, route, fail, differences) {
  const nextState = {id: state?.id};
  const result = (action, status) => ({action, nextState: {...nextState, status}});
  if (!plan) return {action:'stop', nextState:null};
  if (!state || state.id !== plan.id || Object.keys(state).some(key =>
    !['id','status'].includes(key) && !(state.status === 'rejected' && ['confirmedNotAccepted','channel'].includes(key)))) {
    fail('state', 'unverified');
    return {action:'reconcile', nextState:null};
  }
  if (receipt !== undefined) {
    if (differences.length) return {action:'reconcile', nextState:null};
    return result('verified', 'completed');
  }
  if (state.status === 'completed' || state.status === 'cancelled') return result('stop', state.status);
  if (state.status === 'rejected' && state.confirmedNotAccepted === true && state.channel === 'mivo') {
    if (actual && !differences.length && route?.fallback && plan.stop !== 'plan') {
      return result(route.fallback, 'recipe-issued');
    }
    return {action:'stop', nextState:{...state}};
  }
  if (state.status !== 'new') {
    fail('state.status', 'reconcile-only');
    return {action:'reconcile', nextState:null};
  }
  if (differences.length) return result('stop', 'new');
  if (!actual || plan.stop === 'plan') return result('inspect', 'new');
  return result('reserve', 'pending');
}
