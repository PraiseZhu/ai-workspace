// 使用创建回执、完成后摘要和仅含 assistant/tool_use/error 的完整历史。
// 仅在本地处理；别名由同一批采集器分配，不能把会话标识写到公开报告。
export function collector() {
  const seen=new Set();
  return function collect(question,creation,digest,history) {
    const id=creation.target_session_id;
    const route=digest.current_route;
    if (!creation.ok || !digest.ok || !history.ok || creation.workspace_kind!=='dialogue' ||
        !id || id!==digest.session_id || seen.has(id) || digest.phase!=='finished' ||
        history.hasMore!==false || !history.messages?.length) throw Error('会话缺失、复用或未完整结束');
    for (const field of ['model','provider_id','provider_device_id']) {
      if (!route[field] || route[field]!==creation[field]) throw Error('实际来源与创建回执不符');
    }
    if (route.harness!==creation.agent_kind ||
        (['claude-code','pi'].includes(route.harness) && route.provider_id!=='xd') ||
        (['codex','acp'].includes(route.harness) && route.source_kind!=='device')) {
      throw Error('引擎或来源不符');
    }
    const roles=history.query?.roles;
    if (!['assistant','error','tool_use'].every(role=>roles?.includes(role))) throw Error('历史未包含调用和异常');
    if (history.query.order!=='asc') throw Error('需按时间升序读取首答和纠正');
    let previous=-Infinity;
    const answers=history.messages.map(m=>{
      const time=Date.parse(m.createdAt);
      if (!Number.isFinite(time) || time<=previous) throw Error('答卷时间缺失或先后不明');
      previous=time;
      if (m.sessionId!==id || m.role!=='assistant' || m.agentMeta?.turnCompleted!==true ||
          (m.agentMeta.model && m.agentMeta.model!==route.model) || typeof m.content!=='string') {
        throw Error('答卷不完整、调用工具或实际模型漂移');
      }
      return m.content;
    });
    seen.add(id);
    return {session:'paper-'+seen.size,question,route:{harness:route.harness,model:route.model},answers,isolated:true};
  };
}
