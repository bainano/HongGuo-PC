// React 侧适配：把 toggleIntent.mjs 的纯逻辑接成 [状态, 点击, 回填] 三元组。
//
// 用法：
//   const [on, press, sync] = useToggleIntent({
//     targetKey,                 // 换剧/换集的关键字，变化即重置为未互动
//     send: (want) => apiCall(want),   // 返回 { ok, value, error }
//     onSettle,                  // 落定回调（ok / confirmed / error），只在「最后一次意图」落定时触发
//   });
//   on == 界面高亮；press() == 用户点击（立即翻转，不等待请求）；sync(x) == 账号数据回填。
import { useCallback, useEffect, useRef, useState } from 'react';
import { createToggleIntent } from './toggleIntent.mjs';

export default function useToggleIntent({ targetKey = '', initial = false, send, onSettle } = {}) {
  const [value, setValue] = useState(Boolean(initial));
  const ctrlRef = useRef(null);
  const sendRef = useRef(send);
  const settleRef = useRef(onSettle);
  sendRef.current = send;
  settleRef.current = onSettle;

  if (!ctrlRef.current) {
    ctrlRef.current = createToggleIntent({
      initial,
      send: (want) => sendRef.current(want),
      onChange: (next) => setValue(next),
      onSettle: (info) => settleRef.current && settleRef.current(info),
    });
  }
  const ctrl = ctrlRef.current;

  // 卸载时收尾；StrictMode 的「卸载→再挂载」中间那次 dispose 会在下一次 setup 里被 revive 抵消，
  // 保证开发模式下控制器不会被打死（曾出现「点击完全没反应」）。
  useEffect(() => {
    ctrl.revive();
    return () => ctrl.dispose();
  }, [ctrl]);

  const keyRef = useRef(targetKey);
  useEffect(() => {
    if (keyRef.current === targetKey) return;
    keyRef.current = targetKey;
    ctrl.reset(false);
  }, [targetKey, ctrl]);

  const press = useCallback(() => ctrl.press(), [ctrl]);
  const sync = useCallback((v) => ctrl.sync(v), [ctrl]);
  return [value, press, sync];
}
