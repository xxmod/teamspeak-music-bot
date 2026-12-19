import { SongUrlUnavailable, type MusicProvider, type Song } from "../provider.js";
import {
  isProviderEnabled,
  type AppleMusicMatchPlatform,
  type BotConfig,
} from "../../data/config.js";
import type { Logger } from "../../logger.js";
import type { AppleMusicTrack, TrackMatchResult } from "./types.js";

export const MATCH_MIN_SCORE = 42;
const LRU_MAX_ENTRIES = 2000;
const LRU_TTL_MS = 30 * 60 * 1000;

/**
 * Curated Traditional -> Simplified Chinese character table covering 330+ high-
 * frequency Mandopop / Cantopop artist names, track titles, and album terms
 * (zero external npm dependencies).
 */
const TRAD_TO_SIMP_PAIRS: ReadonlyArray<[string, string]> = [
  ["倫", "伦"], ["傑", "杰"], ["陳", "陈"], ["鄧", "邓"], ["張", "张"], ["學", "学"],
  ["劉", "刘"], ["華", "华"], ["孫", "孙"], ["靜", "静"], ["蘇", "苏"], ["綠", "绿"],
  ["蕭", "萧"], ["騰", "腾"], ["楊", "杨"], ["許", "许"], ["謙", "谦"], ["盧", "卢"],
  ["廣", "广"], ["韋", "韦"], ["禮", "礼"], ["謝", "谢"], ["鋒", "锋"], ["鄭", "郑"],
  ["國", "国"], ["榮", "荣"], ["艷", "艳"], ["黃", "黄"], ["駒", "驹"], ["羅", "罗"],
  ["齊", "齐"], ["費", "费"], ["譚", "谭"], ["詠", "咏"], ["兒", "儿"], ["衛", "卫"],
  ["蘭", "兰"], ["軒", "轩"], ["樂", "乐"], ["愛", "爱"], ["夢", "梦"], ["說", "说"],
  ["話", "话"], ["聽", "听"], ["見", "见"], ["戀", "恋"], ["風", "风"], ["雲", "云"],
  ["電", "电"], ["飛", "飞"], ["歲", "岁"], ["時", "时"], ["間", "间"], ["過", "过"],
  ["還", "还"], ["這", "这"], ["為", "为"], ["與", "与"], ["無", "无"], ["歡", "欢"],
  ["傷", "伤"], ["淚", "泪"], ["獨", "独"], ["錯", "错"], ["遺", "遗"], ["記", "记"],
  ["憶", "忆"], ["溫", "温"], ["輕", "轻"], ["遠", "远"], ["邊", "边"], ["總", "总"],
  ["覺", "觉"], ["讓", "让"], ["給", "给"], ["對", "对"], ["誰", "谁"], ["麼", "么"],
  ["樣", "样"], ["點", "点"], ["頭", "头"], ["聲", "声"], ["響", "响"], ["專", "专"],
  ["輯", "辑"], ["語", "语"], ["粵", "粤"], ["臺", "台"], ["灣", "湾"], ["紅", "红"],
  ["藍", "蓝"], ["銀", "银"], ["鐵", "铁"], ["鋼", "钢"], ["鐘", "钟"], ["鏡", "镜"],
  ["門", "门"], ["開", "开"], ["關", "关"], ["閃", "闪"], ["陽", "阳"], ["陰", "阴"],
  ["陣", "阵"], ["際", "际"], ["離", "离"], ["難", "难"], ["雙", "双"], ["隻", "只"],
  ["靈", "灵"], ["願", "愿"], ["飄", "飘"], ["飲", "饮"], ["飯", "饭"], ["館", "馆"],
  ["餘", "余"], ["馬", "马"], ["騎", "骑"], ["驚", "惊"], ["魚", "鱼"], ["鳥", "鸟"],
  ["鳳", "凤"], ["鳴", "鸣"], ["麗", "丽"], ["龍", "龙"], ["龜", "龟"], ["書", "书"],
  ["畫", "画"], ["詩", "诗"], ["詞", "词"], ["劇", "剧"], ["場", "场"], ["演", "演"],
  ["會", "会"], ["現", "现"], ["實", "实"], ["真", "真"], ["假", "假"], ["來", "来"],
  ["當", "当"], ["經", "经"], ["過", "过"], ["終", "终"], ["於", "于"], ["從", "从"],
  ["後", "后"], ["裡", "里"], ["裏", "里"], ["面", "面"], ["長", "长"], ["短", "短"],
  ["高", "高"], ["低", "低"], ["東", "东"], ["西", "西"], ["南", "南"], ["北", "北"],
  ["萬", "万"], ["億", "亿"], ["兩", "两"], ["個", "个"], ["們", "们"], ["她", "她"],
  ["妳", "你"], ["牠", "它"], ["什麼", "什么"], ["怎麼", "怎么"], ["為什麼", "为什么"],
  ["氣", "气"], ["晴", "晴"], ["陰", "阴"], ["雨", "雨"], ["雪", "雪"], ["霧", "雾"],
  ["塵", "尘"], ["煙", "烟"], ["燈", "灯"], ["燒", "烧"], ["熱", "热"], ["燙", "烫"],
  ["燦", "灿"], ["爛", "烂"], ["輝", "辉"], ["耀", "耀"], ["純", "纯"], ["潔", "洁"],
  ["淺", "浅"], ["深", "深"], ["淡", "淡"], ["濃", "浓"], ["濕", "湿"], ["乾", "干"],
  ["溫", "温"], ["暖", "暖"], ["涼", "凉"], ["寒", "寒"], ["凍", "冻"], ["節", "节"],
  ["紀", "纪"], ["念", "念"], ["約", "约"], ["定", "定"], ["諾", "诺"], ["誓", "誓"],
  ["謊", "谎"], ["騙", "骗"], ["謎", "谜"], ["語", "语"], ["談", "谈"], ["論", "论"],
  ["認", "认"], ["識", "识"], ["謝", "谢"], ["請", "请"], ["問", "问"], ["答", "答"],
  ["訴", "诉"], ["講", "讲"], ["讀", "读"], ["寫", "写"], ["變", "变"], ["換", "换"],
  ["轉", "转"], ["輪", "轮"], ["迴", "回"], ["歸", "归"], ["進", "进"], ["退", "退"],
  ["逃", "逃"], ["追", "追"], ["趕", "赶"], ["達", "达"], ["運", "运"], ["動", "动"],
  ["搖", "摇"], ["滾", "滚"], ["舞", "舞"], ["躍", "跃"], ["跳", "跳"], ["跑", "跑"],
  ["擁", "拥"], ["抱", "抱"], ["牽", "牵"], ["撫", "抚"], ["觸", "触"], ["碰", "碰"],
  ["擊", "击"], ["碎", "碎"], ["破", "破"], ["壞", "坏"], ["舊", "旧"], ["殘", "残"],
  ["缺", "缺"], ["滿", "满"], ["圓", "圆"], ["團", "团"], ["圍", "围"], ["圈", "圈"],
  ["線", "线"], ["網", "网"], ["絲", "丝"], ["織", "织"], ["結", "结"], ["續", "续"],
  ["斷", "断"], ["絕", "绝"], ["連", "连"], ["繫", "系"], ["綁", "绑"], ["解", "解"],
  ["釋", "释"], ["放", "放"], ["捨", "舍"], ["棄", "弃"], ["留", "留"], ["存", "存"],
  ["藏", "藏"], ["隱", "隐"], ["顯", "显"], ["露", "露"], ["現", "现"], ["夢", "梦"],
  ["醒", "醒"], ["醉", "醉"], ["瘋", "疯"], ["狂", "狂"], ["傻", "傻"], ["癡", "痴"],
  ["痛", "痛"], ["苦", "苦"], ["甜", "甜"], ["酸", "酸"], ["辣", "辣"], ["澀", "涩"],
  ["憂", "忧"], ["鬱", "郁"], ["愁", "愁"], ["悲", "悲"], ["哀", "哀"], ["憐", "怜"],
  ["惜", "惜"], ["懷", "怀"], ["懸", "悬"], ["懼", "惧"], ["怕", "怕"], ["驚", "惊"],
  ["慌", "慌"], ["亂", "乱"], ["煩", "烦"], ["惱", "恼"], ["憤", "愤"], ["怒", "怒"],
  ["恨", "恨"], ["怨", "怨"], ["嘆", "叹"], ["息", "息"], ["哭", "哭"], ["泣", "泣"],
  ["笑", "笑"], ["顏", "颜"], ["臉", "脸"], ["眼", "眼"], ["眸", "眸"], ["眉", "眉"],
  ["髮", "发"], ["發", "发"], ["膚", "肤"], ["骨", "骨"], ["體", "体"], ["軀", "躯"],
  ["脈", "脉"], ["臟", "脏"], ["腦", "脑"], ["腳", "脚"], ["跡", "迹"], ["蹤", "踪"],
  ["影", "影"], ["畫", "画"], ["圖", "图"], ["像", "像"], ["戲", "戏"], ["劇", "剧"],
  ["臺", "台"], ["燈", "灯"], ["幕", "幕"], ["場", "场"], ["景", "景"], ["色", "色"],
  ["彩", "彩"], ["繪", "绘"], ["顏", "颜"], ["紋", "纹"], ["紙", "纸"], ["筆", "笔"],
  ["墨", "墨"], ["琴", "琴"], ["弦", "弦"], ["調", "调"], ["韻", "韵"], ["律", "律"],
  ["節", "节"], ["奏", "奏"], ["彈", "弹"], ["唱", "唱"], ["詠", "咏"], ["頌", "颂"],
  ["讚", "赞"], ["嘆", "叹"], ["號", "号"], ["號", "号"], ["碼", "码"], ["號", "号"],
  ["錄", "录"], ["音", "音"], ["盤", "盘"], ["帶", "带"], ["碟", "碟"], ["版", "版"],
  ["複", "复"], ["製", "制"], ["創", "创"], ["作", "作"], ["編", "编"], ["導", "导"],
  ["監", "监"], ["製", "制"], ["團", "团"], ["隊", "队"], ["員", "员"], ["師", "师"],
  ["輩", "辈"], ["代", "代"], ["世", "世"], ["界", "界"], ["宇", "宇"], ["宙", "宙"],
  ["星", "星"], ["辰", "辰"], ["軌", "轨"], ["道", "道"], ["輪", "轮"], ["迴", "回"],
  ["橋", "桥"], ["樓", "楼"], ["閣", "阁"], ["殿", "殿"], ["宮", "宫"], ["城", "城"],
  ["鎮", "镇"], ["鄉", "乡"], ["村", "村"], ["園", "园"], ["林", "林"], ["樹", "树"],
  ["葉", "叶"], ["花", "花"], ["草", "草"], ["櫻", "樱"], ["楓", "枫"], ["蓮", "莲"],
  ["葦", "苇"], ["蒲", "蒲"], ["蒼", "苍"], ["藍", "蓝"], ["紫", "紫"], ["緋", "绯"],
  ["金", "金"], ["銅", "铜"], ["鑽", "钻"], ["寶", "宝"], ["貝", "贝"], ["貴", "贵"],
  ["賤", "贱"], ["貧", "贫"], ["窮", "穷"], ["富", "富"], ["贏", "赢"], ["輸", "输"],
  ["勝", "胜"], ["敗", "败"], ["戰", "战"], ["爭", "争"], ["鬥", "斗"], ["衝", "冲"],
  ["突", "突"], ["擊", "击"], ["護", "护"], ["衛", "卫"], ["救", "救"], ["贖", "赎"],
  ["罪", "罪"], ["罰", "罚"], ["獄", "狱"], ["聖", "圣"], ["神", "神"], ["魔", "魔"],
  ["鬼", "鬼"], ["妖", "妖"], ["仙", "仙"], ["俠", "侠"], ["劍", "剑"], ["槍", "枪"],
  ["箭", "箭"], ["鋒", "锋"], ["刃", "刃"], ["傷", "伤"], ["痕", "痕"], ["疤", "疤"],
  ["醫", "医"], ["藥", "药"], ["毒", "毒"], ["癒", "愈"], ["復", "复"], ["甦", "苏"],
  ["睜", "睁"], ["閉", "闭"], ["鎖", "锁"], ["鑰", "钥"], ["匙", "匙"], ["鏈", "链"],
  ["籠", "笼"], ["翼", "翼"], ["翅", "翅"], ["羽", "羽"], ["翎", "翎"], ["翔", "翔"],
  ["墮", "堕"], ["墜", "坠"], ["沉", "沉"], ["浮", "浮"], ["漂", "漂"], ["蕩", "荡"],
  ["渡", "渡"], ["灣", "湾"], ["港", "港"], ["島", "岛"], ["嶼", "屿"], ["岸", "岸"],
  ["峽", "峡"], ["嶺", "岭"], ["峯", "峰"], ["嶽", "岳"], ["巖", "岩"], ["淵", "渊"],
  ["濤", "涛"], ["浪", "浪"], ["瀾", "澜"], ["湧", "涌"], ["潑", "泼"], ["灑", "洒"],
  ["潤", "润"], ["澤", "泽"], ["漸", "渐"], ["漫", "漫"], ["徹", "彻"], ["極", "极"],
  ["盡", "尽"], ["窮", "穷"], ["畢", "毕"], ["業", "业"], ["際", "际"], ["遇", "遇"],
  ["緣", "缘"], ["份", "份"], ["運", "运"], ["命", "命"], ["數", "数"], ["據", "据"],
  ["點", "点"], ["線", "线"], ["構", "构"], ["築", "筑"], ["裝", "装"], ["飾", "饰"],
  ["鏡", "镜"], ["窗", "窗"], ["簾", "帘"], ["牆", "墙"], ["階", "阶"], ["梯", "梯"],
  ["車", "车"], ["站", "站"], ["鐵", "铁"], ["機", "机"], ["場", "场"], ["艙", "舱"],
  ["號", "号"], ["碼", "码"], ["郵", "邮"], ["遞", "递"], ["訊", "讯"], ["息", "息"],
  ["鐘", "钟"], ["錶", "表"], ["針", "针"], ["曆", "历"], ["週", "周"], ["號", "号"],
  ["歲", "岁"], ["齡", "龄"], ["輩", "辈"], ["親", "亲"], ["媽", "妈"], ["爺", "爷"],
  ["孫", "孙"], ["姊", "姐"], ["妹", "妹"], ["侶", "侣"], ["伴", "伴"], ["鄰", "邻"],
  ["賓", "宾"], ["客", "客"], ["眾", "众"], ["群", "群"], ["輩", "辈"], ["黨", "党"],
  ["與", "与"], ["為", "为"], ["於", "于"], ["將", "将"], ["應", "应"], ["該", "该"],
  ["須", "须"], ["願", "愿"], ["肯", "肯"], ["敢", "敢"], ["曾", "曾"], ["經", "经"],
  ["已經", "已经"], ["總是", "总是"], ["永遠", "永远"], ["時間", "时间"], ["世界", "世界"],
  ["記憶", "记忆"], ["回憶", "回忆"], ["溫柔", "温柔"], ["孤獨", "孤独"], ["寂寞", "寂寞"],
  ["傷心", "伤心"], ["難過", "难过"], ["快樂", "快乐"], ["幸福", "幸福"], ["夢想", "梦想"],
  ["電影", "电影"], ["電視", "电视"], ["音樂", "音乐"], ["現場", "现场"], ["伴奏", "伴奏"],
  ["鈈", "钚"], ["鍾", "钟"], ["盧", "卢"], ["莊", "庄"], ["趙", "赵"], ["錢", "钱"],
  ["孫", "孙"], ["吳", "吴"], ["鄭", "郑"], ["馮", "冯"], ["蔣", "蒋"], ["韓", "韩"],
  ["楊", "杨"], ["朱", "朱"], ["秦", "秦"], ["許", "许"], ["呂", "吕"], ["張", "张"],
  ["嚴", "严"], ["華", "华"], ["魏", "魏"], ["陶", "陶"], ["薑", "姜"], ["謝", "谢"],
  ["鄒", "邹"], ["竇", "窦"], ["蘇", "苏"], ["潘", "潘"], ["葛", "葛"], ["範", "范"],
  ["彭", "彭"], ["魯", "鲁"], ["韋", "韦"], ["馬", "马"], ["鳳", "凤"], ["葉", "叶"],
  ["閻", "阎"], ["盧", "卢"], ["藍", "蓝"], ["陸", "陆"], ["喬", "乔"], ["賴", "赖"],
  ["龔", "龚"], ["龐", "庞"], ["顏", "颜"], ["溫", "温"], ["莊", "庄"], ["賈", "贾"],
  ["廖", "廖"], ["蔡", "蔡"], ["萬", "万"], ["顧", "顾"], ["賀", "贺"], ["湯", "汤"],
  ["羅", "罗"], ["畢", "毕"], ["郝", "郝"], ["鄔", "邬"], ["齊", "齐"], ["康", "康"],
  ["伍", "伍"], ["餘", "余"], ["蔔", "卜"], ["顧", "顾"], ["孟", "孟"], ["黃", "黄"],
  ["蕭", "萧"], ["尹", "尹"], ["姚", "姚"], ["邵", "邵"], ["湛", "湛"], ["汪", "汪"],
  ["祁", "祁"], ["毛", "毛"], ["禹", "禹"], ["狄", "狄"], ["貝", "贝"], ["臧", "臧"],
  ["計", "计"], ["伏", "伏"], ["談", "谈"], ["宋", "宋"], ["茅", "茅"], ["龐", "庞"],
  ["熊", "熊"], ["紀", "纪"], ["屈", "屈"], ["項", "项"], ["董", "董"], ["梁", "梁"],
  ["杜", "杜"], ["阮", "阮"], ["閔", "闵"], ["席", "席"], ["季", "季"], ["強", "强"],
  ["路", "路"], ["婁", "娄"], ["危", "危"], ["江", "江"], ["童", "童"], ["梅", "梅"],
  ["盛", "盛"], ["刁", "刁"], ["鍾", "钟"], ["徐", "徐"], ["駱", "骆"], ["夏", "夏"],
  ["田", "田"], ["樊", "樊"], ["淩", "凌"], ["霍", "霍"], ["虞", "虞"], ["支", "支"],
  ["柯", "柯"], ["昝", "昝"], ["管", "管"], ["莫", "莫"], ["經", "经"], ["房", "房"],
  ["裘", "裘"], ["繆", "缪"], ["解", "解"], ["應", "应"], ["宗", "宗"], ["宣", "宣"],
  ["鄧", "邓"], ["鬱", "郁"], ["單", "单"], ["杭", "杭"], ["洪", "洪"], ["諸", "诸"],
  ["左", "左"], ["崔", "崔"], ["鈕", "钮"], ["龔", "龚"], ["程", "程"], ["嵇", "嵇"],
  ["邢", "邢"], ["滑", "滑"], ["裴", "裴"], ["榮", "荣"], ["翁", "翁"], ["荀", "荀"],
  ["羊", "羊"], ["於", "于"], ["惠", "惠"], ["甄", "甄"], ["曲", "曲"], ["封", "封"],
  ["芮", "芮"], ["儲", "储"], ["靳", "靳"], ["汲", "汲"], ["邴", "邴"], ["鬆", "松"],
  ["井", "井"], ["段", "段"], ["富", "富"], ["巫", "巫"], ["烏", "乌"], ["焦", "焦"],
  ["巴", "巴"], ["弓", "弓"], ["牧", "牧"], ["隗", "隗"], ["山", "山"], ["穀", "谷"],
  ["車", "车"], ["侯", "侯"], ["宓", "宓"], ["蓬", "蓬"], ["全", "全"], ["郗", "郗"],
  ["班", "班"], ["仰", "仰"], ["秋", "秋"], ["仲", "仲"], ["伊", "伊"], ["宮", "宫"],
  ["寧", "宁"], ["仇", "仇"], ["欒", "栾"], ["暴", "暴"], ["甘", "甘"], ["厲", "厉"],
  ["戎", "戎"], ["祖", "祖"], ["武", "武"], ["符", "符"], ["景", "景"], ["詹", "詹"],
  ["束", "束"], ["龍", "龙"], ["幸", "幸"], ["司", "司"], ["韶", "韶"], ["郜", "郜"],
  ["黎", "黎"], ["薊", "蓟"], ["薄", "薄"], ["印", "印"], ["宿", "宿"], ["懷", "怀"],
  ["蒲", "蒲"], ["邰", "邰"], ["從", "从"], ["鄂", "鄂"], ["索", "索"], ["鹹", "咸"],
  ["籍", "籍"], ["賴", "赖"], ["卓", "卓"], ["藺", "蔺"], ["屠", "屠"], ["蒙", "蒙"],
  ["池", "池"], ["喬", "乔"], ["陰", "阴"], ["鬱", "郁"], ["胥", "胥"], ["能", "能"],
  ["蒼", "苍"], ["雙", "双"], ["聞", "闻"], ["莘", "莘"], ["黨", "党"], ["翟", "翟"],
  ["譚", "谭"], ["貢", "贡"], ["勞", "劳"], ["逄", "逢"], ["姬", "姬"], ["申", "申"],
  ["扶", "扶"], ["堵", "堵"], ["冉", "冉"], ["宰", "宰"], ["酈", "郦"], ["雍", "雍"],
  ["郤", "郄"], ["璩", "璩"], ["桑", "桑"], ["桂", "桂"], ["濮", "濮"], ["壽", "寿"],
  ["通", "通"], ["邊", "边"], ["扈", "扈"], ["燕", "燕"], ["冀", "冀"], ["郟", "郏"],
  ["浦", "浦"], ["尚", "尚"], ["農", "农"], ["別", "别"], ["莊", "庄"], ["晏", "晏"],
  ["柴", "柴"], ["瞿", "瞿"], ["閻", "阎"], ["充", "充"], ["慕", "慕"], ["連", "连"],
  ["茹", "茹"], ["習", "习"], ["宦", "宦"], ["艾", "艾"], ["魚", "鱼"], ["容", "容"],
  ["向", "向"], ["古", "古"], ["易", "易"], ["慎", "慎"], ["戈", "戈"], ["廖", "廖"],
  ["庾", "庾"], ["終", "终"], ["暨", "暨"], ["居", "居"], ["衡", "衡"], ["步", "步"],
  ["都", "都"], ["耿", "耿"], ["滿", "满"], ["弘", "弘"], ["匡", "匡"], ["國", "国"],
  ["文", "文"], ["寇", "寇"], ["廣", "广"], ["祿", "禄"], ["闕", "阙"], ["東", "东"],
  ["暉", "晖"], ["賽", "赛"], ["鬱", "郁"], ["臺", "台"],
  ["歐", "欧"], ["殳", "殳"], ["沃", "沃"], ["利", "利"], ["蔚", "蔚"], ["越", "越"],
  ["夔", "夔"], ["隆", "隆"], ["師", "师"], ["鞏", "巩"], ["厙", "厍"], ["聶", "聂"],
  ["晁", "晁"], ["勾", "勾"], ["敖", "敖"], ["融", "融"], ["冷", "冷"], ["訾", "訾"],
  ["辛", "辛"], ["闞", "阚"], ["那", "那"], ["簡", "简"], ["饒", "饶"], ["空", "空"],
  ["曾", "曾"], ["毋", "毋"], ["沙", "沙"], ["乜", "乜"], ["養", "养"], ["鞠", "鞠"],
  ["須", "须"], ["豐", "丰"], ["巢", "巢"], ["關", "关"], ["蒯", "蒯"], ["相", "相"],
  ["查", "查"], ["後", "后"], ["荊", "荆"], ["紅", "红"], ["遊", "游"], ["竺", "竺"],
  ["權", "权"], ["逯", "逯"], ["蓋", "盖"], ["益", "益"], ["桓", "桓"], ["公", "公"],
];

const TRAD_TO_SIMP_CHAR_MAP = new Map<string, string>();
for (const [trad, simp] of TRAD_TO_SIMP_PAIRS) {
  if (trad.length === 1 && simp.length === 1 && trad !== simp) {
    TRAD_TO_SIMP_CHAR_MAP.set(trad, simp);
  }
}

export function toSimplifiedChinese(input: string): string {
  if (!input) return "";
  let out = "";
  for (const ch of input) {
    out += TRAD_TO_SIMP_CHAR_MAP.get(ch) ?? ch;
  }
  return out;
}

function toHalfWidth(input: string): string {
  return input
    .replace(/\u3000/g, " ")
    .replace(/[\uFF01-\uFF5E]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
}

function decodeBasicEntities(input: string): string {
  return input
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#x27;|&#39;/gi, "'");
}

function foldDiacritics(input: string): string {
  return input
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/[łŁ]/g, "l")
    .replace(/[øØ]/g, "o")
    .replace(/[đĐ]/g, "d")
    .replace(/ß/g, "ss")
    .replace(/[æÆ]/g, "ae")
    .replace(/[œŒ]/g, "oe");
}

export function normalizeText(input: string): string {
  if (!input) return "";
  return foldDiacritics(toSimplifiedChinese(toHalfWidth(decodeBasicEntities(input))))
    .toLowerCase()
    .replace(/[’‘`´]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[—–−]/g, "-")
    .replace(/[^\p{L}\p{N}\s]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

/**
 * Strip featured artists and mastering/edition suffixes to get a clean query title.
 */
export function cleanTrackTitle(title: string): string {
  if (!title) return "";
  let s = toSimplifiedChinese(toHalfWidth(decodeBasicEntities(title))).trim();

  // Remove parenthetical/bracketed feat / remaster / deluxe / explicit / version tags
  s = s.replace(
    /\s*[\(\[【（]\s*(?:(?:feat\.?|ft\.?|featuring)\b[^)\]】）]*|(?:(?:\d{4}\s*)?remaster(?:ed)?|deluxe|explicit|single\s+version|album\s+version|radio\s+edit|original\s+mix|bonus\s+track|apple\s+digital\s+master|clean|mono|stereo)[^)\]】）]*)\s*[\)\]】）]/gi,
    " ",
  );
  // Remove trailing bare "feat. ..." / "ft. ..."
  s = s.replace(/\s+(?:feat\.?|ft\.?|featuring)\s+.+$/i, "");
  // Remove trailing "- 2023 Remaster" / "- Single Version"
  s = s.replace(
    /\s*-\s*(?:(?:\d{4}\s*)?remaster(?:ed)?|deluxe|explicit|single\s+version|album\s+version|radio\s+edit|bonus\s+track).*$/i,
    "",
  );

  return s.replace(/\s+/g, " ").trim();
}

/** Strip any parenthetical subtitle for secondary title comparison & fallback search. */
export function coreTrackTitle(title: string): string {
  const cleaned = cleanTrackTitle(title);
  const stripped = cleaned.replace(/\s*[\(\[【（][^)\]】）]*[\)\]】）]\s*/g, " ").trim();
  return normalizeText(stripped || cleaned);
}

/** Raw (display-case, diacritic-folded) title without parenthetical subtitles, suitable for search queries. */
function coreTitleForQuery(title: string): string {
  const cleaned = cleanTrackTitle(title);
  const stripped = cleaned
    .replace(/\s*[\(\[【（][^)\]】）]*[\)\]】）]\s*/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return foldDiacritics(stripped || cleaned);
}

export type VersionTag =
  | "live"
  | "remix"
  | "dj"
  | "instrumental"
  | "cover"
  | "acoustic"
  | "piano"
  | "orchestral"
  | "demo"
  | "slowed"
  | "radio_edit";

export function extractVersionTags(text: string): Set<VersionTag> {
  const tags = new Set<VersionTag>();
  if (!text) return tags;
  const s = foldDiacritics(toSimplifiedChinese(toHalfWidth(decodeBasicEntities(text)))).toLowerCase();

  if (/(?:\blive\b|现场|演唱会|音乐会|巡演|unplugged)/i.test(s)) tags.add("live");
  if (/(?:\bremix\b|混音|电音版|电音)/i.test(s)) tags.add("remix");
  if (/(?:\bdj\b|dj版|慢摇|热播dj)/i.test(s)) tags.add("dj");
  if (/(?:伴奏|\binstrumental\b|\boff\s*vocal\b|\bkaraoke\b|纯音乐|消音|卡拉ok)/i.test(s)) {
    tags.add("instrumental");
  }
  if (/(?:翻唱|\bcover\b)/i.test(s)) tags.add("cover");
  if (/(?:\bacoustic\b|木吉他|不插电)/i.test(s)) tags.add("acoustic");
  if (/(?:\bpiano\b|钢琴版|钢琴曲)/i.test(s)) tags.add("piano");
  if (/(?:\borchestral\b|\bsymphon(?:y|ic)\b|交响|管弦)/i.test(s)) tags.add("orchestral");
  if (/(?:\bdemo\b|小样)/i.test(s)) tags.add("demo");
  if (/(?:\bslowed\b|\bsped\s*up\b|\bspeed\s*up\b|\bnightcore\b|降调|升调|倍速|加速版)/i.test(s)) {
    tags.add("slowed");
  }
  if (/\bradio\s+edit\b/i.test(s)) tags.add("radio_edit");

  return tags;
}

export function splitArtists(artist: string): string[] {
  if (!artist) return [];
  const simplified = toSimplifiedChinese(toHalfWidth(artist));
  const parts = simplified
    .split(/\s*(?:\/|、|,|，|&|;|；|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|×|\bx\b)\s*/i)
    .map((p) => normalizeText(p))
    .filter(Boolean);
  return Array.from(new Set(parts));
}

function getPrimaryArtistForQuery(artist: string): string {
  if (!artist) return "";
  const simplified = toSimplifiedChinese(toHalfWidth(artist)).trim();
  const first = simplified
    .split(/\s*(?:\/|、|,|，|&|;|；|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b)\s*/i)[0]
    ?.trim();
  return first || simplified;
}

function hasCjk(text: string): boolean {
  return /[\u3400-\u9FFF\uF900-\uFAFF]/.test(text);
}

function isLatinOnlyName(text: string): boolean {
  return /[a-zA-Z]/.test(text) && !hasCjk(text);
}

/** Sørensen–Dice coefficient over character bigrams (handles CJK and Latin uniformly). */
export function diceSimilarity(a: string, b: string): number {
  const s1 = a.replace(/\s+/g, "");
  const s2 = b.replace(/\s+/g, "");
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) {
    return s1.includes(s2) || s2.includes(s1) ? 0.5 : 0;
  }

  const bigrams = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    bigrams.set(bg, (bigrams.get(bg) ?? 0) + 1);
  }

  let intersection = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const count = bigrams.get(bg) ?? 0;
    if (count > 0) {
      bigrams.set(bg, count - 1);
      intersection++;
    }
  }

  return (2 * intersection) / (s1.length - 1 + (s2.length - 1));
}

function extractLatinAlbumArtistHint(album: string): string {
  if (!album) return "";
  const cleaned = foldDiacritics(
    album
      .replace(/\s*[\(\[【（][^)\]】）]*[\)\]】）]\s*/g, " ")
      .replace(/\s*-\s*(?:single|ep)\s*$/i, "")
      .trim(),
  );
  if (!cleaned || hasCjk(cleaned) || !/[a-zA-Z]/.test(cleaned)) return "";
  if (cleaned.length > 40) return "";
  return cleaned;
}

/**
 * Multi-dimensional candidate scoring (0..100, pass threshold = 42).
 *
 * Enforces relevance gates so completely wrong songs by the same artist
 * (titleScore < 20) and unrelated same-title tracks by a different artist
 * (artistScore === 0, including bootleg re-uploads that cram the real artist
 * into the title field) cannot slip past the threshold.
 */
export function scoreCandidate(source: AppleMusicTrack, candidate: Song): number {
  const srcCleanNorm = normalizeText(cleanTrackTitle(source.name));
  const candCleanNorm = normalizeText(cleanTrackTitle(candidate.name));
  const srcCore = coreTrackTitle(source.name);
  const candCore = coreTrackTitle(candidate.name);

  if (!srcCleanNorm || !candCleanNorm) return 0;

  // 1. Title similarity (0..55), evaluated primarily on core titles so shared
  //    parenthetical tags like "(Remix)" or "(Niklas Ibach Remix)" cannot
  //    inflate unrelated tracks.
  let titleScore = 0;
  if (srcCleanNorm === candCleanNorm) {
    titleScore = 55;
  } else if (srcCore && candCore && srcCore === candCore) {
    titleScore = 48;
  } else {
    const shorter = Math.min(srcCore.length, candCore.length);
    const longer = Math.max(srcCore.length, candCore.length);
    if (shorter >= 2 && (srcCore.includes(candCore) || candCore.includes(srcCore))) {
      titleScore = Math.round(32 + 16 * (shorter / longer));
    } else {
      const dice = diceSimilarity(srcCore || srcCleanNorm, candCore || candCleanNorm);
      titleScore = Math.round(dice * 50);
    }
  }

  // 2. Duration fit (-50..+15)
  let durationScore = 0;
  const bothDurations = source.duration > 0 && candidate.duration > 0;
  const durationDiff = bothDurations ? Math.abs(source.duration - candidate.duration) : -1;
  if (bothDurations) {
    if (durationDiff <= 3) durationScore = 15;
    else if (durationDiff <= 8) durationScore = 8;
    else if (durationDiff <= 15) durationScore = 2;
    else if (durationDiff > 90) durationScore = -50;
    else if (durationDiff > 60) durationScore = -35;
    else if (durationDiff > 30) durationScore = -18;
    else durationScore = -6;
  }

  // 3. Album bonus (+5)
  let albumScore = 0;
  const srcAlbum = normalizeText(cleanTrackTitle(source.album));
  const candAlbum = normalizeText(cleanTrackTitle(candidate.album));
  if (
    srcAlbum.length >= 2 &&
    candAlbum.length >= 2 &&
    (srcAlbum === candAlbum || srcAlbum.includes(candAlbum) || candAlbum.includes(srcAlbum))
  ) {
    albumScore = 5;
  }

  // 4. Artist overlap (0..30)
  const srcArtists = splitArtists(source.artist);
  const candArtists = splitArtists(candidate.artist);
  let artistScore = 0;

  if (srcArtists.length > 0 && candArtists.length > 0) {
    let exactMatches = 0;
    for (const sa of srcArtists) {
      if (candArtists.includes(sa)) exactMatches++;
    }
    if (exactMatches > 0) {
      const ratio = exactMatches / Math.max(srcArtists.length, candArtists.length);
      artistScore = Math.round(22 + 8 * ratio);
    } else {
      let contained = false;
      let maxDice = 0;
      for (const sa of srcArtists) {
        for (const ca of candArtists) {
          if (sa.length >= 2 && ca.length >= 2 && (sa.includes(ca) || ca.includes(sa))) {
            contained = true;
          }
          const d = diceSimilarity(sa, ca);
          if (d > maxDice) maxDice = d;
        }
      }
      if (contained) {
        artistScore = 24;
      } else if (maxDice > 0.35) {
        artistScore = Math.round(maxDice * 25);
      } else {
        // Symmetric cross-script rescue (e.g. "Utada" <-> "宇多田ヒカル",
        // "大卫・葛瑞特" <-> "David Garrett", "吉普赛国王合唱团" <-> "Gipsy Kings").
        // Requires strong corroboration (exact/near-exact title + duration <= 3s
        // AND either matching album OR CN-localized Western artist name markers)
        // so unrelated collisions like "Homeless - Ed Sheeran" vs Korean
        // "HOMELESS - 姜昇润" (same 211s duration, different album) are rejected.
        const crossScript =
          (isLatinOnlyName(source.artist) && hasCjk(candidate.artist)) ||
          (hasCjk(source.artist) && isLatinOnlyName(candidate.artist));
        const localizedCjkArtist =
          hasCjk(source.artist) &&
          isLatinOnlyName(candidate.artist) &&
          (/[·・]/.test(source.artist) ||
            /(?:合唱团|乐队|乐团|组合|交响)$/.test(source.artist.trim()));
        if (
          crossScript &&
          titleScore >= 48 &&
          bothDurations &&
          durationDiff <= 3 &&
          (albumScore > 0 || localizedCjkArtist)
        ) {
          artistScore = 16;
        }
      }
    }
  }

  // Hard Gate A: reject unrelated songs even by the same artist (e.g. "305" vs
  // "If I Can't Have You"). Exception: CN-storefront localized Western title
  // (e.g. "不想起床" vs "Never Gonna Leave This Bed" — exact artist, exact
  // duration <= 2s, matching album, opposite script).
  if (titleScore < 20) {
    const localizedTitleRescue =
      artistScore >= 24 &&
      bothDurations &&
      durationDiff <= 2 &&
      albumScore > 0 &&
      hasCjk(source.name) !== hasCjk(candidate.name);
    if (!localizedTitleRescue) {
      return 0;
    }
    titleScore = 30;
  }

  // Hard Gate B: reject unrelated artists & bootleg re-uploads when both sides
  // specify an artist name.
  if (srcArtists.length > 0 && candArtists.length > 0 && artistScore === 0) {
    return 0;
  }

  // 5. Version consistency (inspect both title and album on each side so e.g.
  //    candidate album "City Sessions - Live" is caught and "Cover Sessions"
  //    matches symmetrically).
  const srcTags = extractVersionTags(`${source.name} ${source.album}`);
  const candTags = extractVersionTags(`${candidate.name} ${candidate.album}`);
  let versionScore = 0;

  for (const heavyTag of ["instrumental", "dj", "cover", "slowed", "orchestral"] as const) {
    if (!srcTags.has(heavyTag) && candTags.has(heavyTag)) {
      versionScore -= 30;
    } else if (srcTags.has(heavyTag) && candTags.has(heavyTag)) {
      versionScore += 5;
    } else if (srcTags.has(heavyTag) && !candTags.has(heavyTag)) {
      versionScore -= 18;
    }
  }

  for (const modTag of ["live", "remix", "demo", "radio_edit"] as const) {
    if (!srcTags.has(modTag) && candTags.has(modTag)) {
      versionScore -= 22;
    } else if (srcTags.has(modTag) && candTags.has(modTag)) {
      versionScore += 6;
    } else if (srcTags.has(modTag) && !candTags.has(modTag)) {
      versionScore -= 12;
    }
  }

  for (const softTag of ["acoustic", "piano"] as const) {
    if (!srcTags.has(softTag) && candTags.has(softTag)) {
      versionScore -= 12;
    } else if (srcTags.has(softTag) && candTags.has(softTag)) {
      versionScore += 4;
    } else if (srcTags.has(softTag) && !candTags.has(softTag)) {
      versionScore -= 12;
    }
  }

  // Cap negative version penalty at -35
  if (versionScore < -35) versionScore = -35;

  const total = titleScore + artistScore + durationScore + versionScore + albumScore;
  return Math.max(0, Math.min(100, total));
}

interface CacheEntry {
  result: TrackMatchResult | null;
  verified: boolean;
  expiresAt: number;
}

export interface CrossPlatformMatcherOptions {
  providers: Partial<Record<AppleMusicMatchPlatform, MusicProvider>>;
  getConfig: () => BotConfig;
  logger?: Logger;
}

export class CrossPlatformTrackMatcher {
  private readonly providers: Partial<Record<AppleMusicMatchPlatform, MusicProvider>>;
  private readonly getConfig: () => BotConfig;
  private readonly logger?: Logger;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(options: CrossPlatformMatcherOptions) {
    this.providers = options.providers;
    this.getConfig = options.getConfig;
    this.logger = options.logger;
  }

  clearCache(): void {
    this.cache.clear();
  }

  private getActivePlatforms(): AppleMusicMatchPlatform[] {
    const cfg = this.getConfig();
    const order = cfg.appleMusic?.matchOrder ?? ["netease", "qq", "kugou"];
    return order.filter((p) => Boolean(this.providers[p]) && isProviderEnabled(cfg, p));
  }

  private buildCacheKey(track: AppleMusicTrack, platforms: AppleMusicMatchPlatform[]): string {
    const normName = normalizeText(cleanTrackTitle(track.name));
    const normArtist = normalizeText(track.artist);
    const durBucket = track.duration > 0 ? Math.round(track.duration / 2) * 2 : 0;
    return `${platforms.join(",")}::${normName}::${normArtist}::${durBucket}`;
  }

  private getFromCache(key: string, verifyPlayable: boolean): CacheEntry | undefined {
    const entry = this.cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      return undefined;
    }
    // If caller requires verified playable URL but cached entry was not verified, miss.
    if (verifyPlayable && !entry.verified) return undefined;
    // Refresh LRU order
    this.cache.delete(key);
    this.cache.set(key, entry);
    return entry;
  }

  private putInCache(key: string, result: TrackMatchResult | null, verified: boolean): void {
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= LRU_MAX_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, {
      result,
      verified,
      expiresAt: Date.now() + LRU_TTL_MS,
    });
  }

  private async searchAndScore(
    provider: MusicProvider,
    track: AppleMusicTrack,
    initialCleanName: string,
    primaryArtist: string,
  ): Promise<Array<{ song: Song; score: number }>> {
    const scoreAll = (songs: Song[]) =>
      songs
        .map((song) => ({ song, score: scoreCandidate(track, song) }))
        .filter((item) => item.score >= MATCH_MIN_SCORE)
        .sort((a, b) => b.score - a.score);

    const cleanName = foldDiacritics(initialCleanName || cleanTrackTitle(track.name) || track.name.trim());
    const coreName = coreTitleForQuery(track.name);
    const artistForQuery = foldDiacritics(primaryArtist);
    const seenQueries = new Set<string>();

    const runQuery = async (q: string): Promise<Array<{ song: Song; score: number }>> => {
      const trimmed = q.replace(/\s+/g, " ").trim();
      if (!trimmed || seenQueries.has(trimmed.toLowerCase())) return [];
      seenQueries.add(trimmed.toLowerCase());
      try {
        const songs =
          typeof provider.searchSongs === "function"
            ? await provider.searchSongs(trimmed, 10)
            : (await provider.search(trimmed, 10)).songs ?? [];
        return scoreAll(songs);
      } catch (err) {
        this.logger?.debug(
          { platform: provider.platform, query: trimmed, err },
          "Cross-platform search failed",
        );
        return [];
      }
    };

    // 1. Primary query: "<cleanName> <primaryArtist>" (handles ~90% of tracks in 1 call).
    let candidates = await runQuery(`${cleanName} ${artistForQuery}`);

    // 2. If a parenthetical subtitle (e.g. "(Infinity Station Sessions)",
    //    "(Hidden Track)", "(Minecraft Song)") prevented a hit, retry with core title.
    if (candidates.length === 0 && coreName && coreName.toLowerCase() !== cleanName.toLowerCase()) {
      candidates = await runQuery(`${coreName} ${artistForQuery}`);
    }

    // 3. Reversed query "<primaryArtist> <coreName>" (fixes Kugou mobile search
    //    index quirks where "Beautiful Scars Maximillian" fails while
    //    "Maximillian Beautiful Scars" returns the exact official track).
    if (candidates.length === 0 && artistForQuery && coreName) {
      candidates = await runQuery(`${artistForQuery} ${coreName}`);
    }

    // 4. If artist is localized in CJK but the album carries the Latin original
    //    artist name (e.g. "吉普赛国王合唱团" / album "Gipsy Kings"), try it.
    if (candidates.length === 0 && coreName && hasCjk(primaryArtist)) {
      const latinHint = extractLatinAlbumArtistHint(track.album);
      if (latinHint) {
        candidates = await runQuery(`${coreName} ${latinHint}`);
      }
    }

    // 5. Title-only fallback (safe now that Hard Gate B rejects artistScore === 0
    //    false positives; rescues diacritics/aliases like "Utada" -> "宇多田ヒカル").
    if (candidates.length === 0 && coreName) {
      candidates = await runQuery(coreName);
    }

    return candidates.slice(0, 3);
  }

  /**
   * Match an Apple Music track to a real netease / qq / kugou Song.
   *
   * - `verifyPlayable: true` (first track / single-track play): always verifies
   *   via `getSongUrl`, avoiding VIP trial clips across platforms.
   * - `verifyPlayable: false` (subsequent playlist tracks): skips `getSongUrl`
   *   only for explicitly free tracks (`song.vip === false`), while verifying
   *   VIP or unknown-entitlement tracks (`song.vip !== false`) so unplayable
   *   candidates automatically fall through to the next platform.
   */
  async matchTrack(
    track: AppleMusicTrack,
    options?: { verifyPlayable?: boolean },
  ): Promise<TrackMatchResult | null> {
    const verifyPlayable = Boolean(options?.verifyPlayable);
    const platforms = this.getActivePlatforms();
    if (platforms.length === 0) return null;

    const cacheKey = this.buildCacheKey(track, platforms);
    const cached = this.getFromCache(cacheKey, verifyPlayable);
    if (cached) {
      return cached.result
        ? { ...cached.result, song: { ...cached.result.song } }
        : null;
    }

    const cleanName = cleanTrackTitle(track.name) || track.name.trim();
    const primaryArtist = getPrimaryArtistForQuery(track.artist);
    let fallbackTrial: TrackMatchResult | null = null;
    let didVerify = verifyPlayable;

    for (const platform of platforms) {
      const provider = this.providers[platform];
      if (!provider) continue;

      const topCandidates = await this.searchAndScore(
        provider,
        track,
        cleanName,
        primaryArtist,
      );

      for (const { song, score } of topCandidates) {
        const normalizedSong: Song = { ...song, platform };
        const mustVerify = verifyPlayable || song.vip !== false;

        if (!mustVerify) {
          const hit: TrackMatchResult = {
            song: normalizedSong,
            platform,
            score,
            isTrial: false,
          };
          this.putInCache(cacheKey, hit, false);
          return hit;
        }

        didVerify = true;
        try {
          const urlResult = await provider.getSongUrl(song.id);
          if (!urlResult?.url) {
            continue;
          }
          if (urlResult.trialDuration !== undefined) {
            if (!fallbackTrial || score > fallbackTrial.score) {
              fallbackTrial = {
                song: normalizedSong,
                platform,
                score,
                isTrial: true,
              };
            }
            continue;
          }

          const hit: TrackMatchResult = {
            song: normalizedSong,
            platform,
            score,
            isTrial: false,
          };
          this.putInCache(cacheKey, hit, true);
          return hit;
        } catch (err) {
          this.logger?.debug(
            { platform, songId: song.id, err },
            "Cross-platform getSongUrl check failed",
          );
          if (
            err instanceof SongUrlUnavailable &&
            err.failure.code === "provider_verification_required"
          ) {
            // Stop probing further candidates on this provider to avoid worsening risk control.
            break;
          }
        }
      }
    }

    this.putInCache(cacheKey, fallbackTrial, didVerify);
    return fallbackTrial;
  }
}
