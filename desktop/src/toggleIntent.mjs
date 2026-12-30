// 可中断的开关式写操作（收藏 / 点赞这类「一个布尔状态」的账号真写）。
//
// 目标：允许用户在请求还没回来时继续点——每次点击都立刻翻转界面，
// 请求串行、合并：同一时刻最多一个在途写；期间的新点击只更新「最新意图」，
// 等这次落定后如果意图已变，再按最新意图补一次请求。
// 结果：最终状态永远等于最后一次点击的意图，且不会被早先请求的迟到响应覆盖。
//
// 纯逻辑（不依赖 React / DOM），便于单测；React 侧适配见 useToggleIntent.js。

export function createToggleIntent({ initial = false, send, onChange, onSettle } = {}) {
  let confirmed = Boolean(initial); // 账号侧已确认的状态（最后一次成功回执）
  let desired = Boolean(initial); // 用户最新意图（界面展示的就是它）
  let inflight = null; // { want } —— 同一时刻只允许一个在途请求
  let epoch = 0; // 目标切换（换剧/换集）计数：变化即丢弃旧目标的回执
  let disposed = false;

  const emit = () => {
    if (!disposed && typeof onChange === 'function') onChange(desired);
  };

  async function run() {
    if (disposed || inflight) return;
    if (desired === confirmed) return; // 已与账号状态一致，无需再写

    const want = desired;
    const myEpoch = epoch;
    const job = { want };
    inflight = job;

    let result;
    try {
      result = await send(want);
    } catch (err) {
      result = { ok: false, error: err?.data?.error || err?.message || '操作失败，请稍后重试' };
    }

    // 目标已切换 / 已被重置 / 已有更新的请求接手：本次回执作废
    if (disposed || epoch !== myEpoch || inflight !== job) return;
    inflight = null;

    const ok = Boolean(result && result.ok);
    if (ok) confirmed = typeof result.value === 'boolean' ? result.value : want;

    // 在途期间用户又点过：不作提示、不回滚，直接按最新意图继续
    if (desired !== want) {
      run();
      return;
    }

    if (ok) {
      if (desired !== confirmed) {
        // 服务端回执与请求不一致（极少见）：以账号实际状态为准
        desired = confirmed;
        emit();
      }
      if (typeof onSettle === 'function') onSettle({ ok: true, confirmed });
    } else {
      desired = confirmed; // 失败回滚到账号已确认的状态
      emit();
      if (typeof onSettle === 'function') onSettle({ ok: false, confirmed, error: result?.error || '操作失败，请稍后重试' });
    }
  }

  return {
    // 用户点击：立刻翻转界面，然后（若空闲）发请求
    press() {
      if (disposed) return desired;
      desired = !desired;
      emit();
      run();
      return desired;
    },
    // 用账号数据回填真实状态（登录/换号/列表刷新后调用）；有在途写时以本地意图为准
    sync(value) {
      if (disposed || inflight) return;
      const flag = Boolean(value);
      if (flag === desired && flag === confirmed) return;
      confirmed = flag;
      desired = flag;
      epoch += 1;
      emit();
    },
    // 目标切换（换剧/换集）：回到未互动，并丢弃旧目标的在途回执
    reset(value = false) {
      if (disposed) return;
      epoch += 1;
      inflight = null;
      confirmed = Boolean(value);
      desired = Boolean(value);
      emit();
    },
    dispose() {
      disposed = true;
      inflight = null;
    },
    // 复活：React StrictMode（开发模式）会「挂载→卸载→再挂载」跑一遍 effect，
    // 上一轮的 dispose 不能把控制器永久打死，否则每次点击都变成空操作。
    revive() {
      disposed = false;
    },
    get value() {
      return desired;
    },
    get confirmedValue() {
      return confirmed;
    },
  };
}
