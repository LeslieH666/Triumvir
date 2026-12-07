import { Pill } from '../ui';

/** 本地操作（换色、调间距、混搭、批注）不调用任何 Agent，不消耗额度 */
export function ZeroQuota(): React.JSX.Element {
  return (
    <span className="dz-zero" title="本地完成，不调用 Agent，不消耗额度">
      <Pill tone="ok">0 额度</Pill>
    </span>
  );
}
