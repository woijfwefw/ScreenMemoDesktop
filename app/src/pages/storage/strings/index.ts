/** 存储页各部分的英文词典合在一起（i18n.ts 合并进 EN） */
import PAGE from "./page";
import HERO from "./hero";
import RULER from "./ruler";
import FOOTPRINT from "./footprint";
import SIDE from "./side";
import APPS from "./apps";

const STORAGE_EN: Record<string, string> = { ...PAGE, ...HERO, ...RULER, ...FOOTPRINT, ...SIDE, ...APPS };
export default STORAGE_EN;
