#!/usr/bin/env python3
"""Makes the console's fonts (fonts/*.woff2) from the original files.

Needed only to change the characters. Requires fonttools and brotli:
  python3 scripts/subset-fonts.py ZenMaruGothic-Medium.ttf ZenMaruGothic-Bold.ttf Quicksand[wght].ttf

Sources: https://github.com/googlefonts/zen-marugothic and
https://github.com/andrew-paglinawan/QuicksandFamily (both SIL Open Font License 1.1).
"""
import os
import sys

from fontTools import subset
from fontTools.otlLib.builder import buildSinglePos
from fontTools.ttLib.tables import otTables
from fontTools.ttLib.tables.otBase import ValueRecord

OUT = os.path.join(os.path.dirname(__file__), '..', 'fonts')

# Kanji of JIS level 2 and beyond that turn up in everyday text. Any other character is drawn with a system font.
EXTRA = (
    '丼傲剝喩嗅嘲彙怨恣惧慄憬摯曖楷毀沃潰瘍痩箋籠綻緻羞羨脊臆苛萎蔑蔽訃詮諧謎貪賂踪辣遡遜錮隙頰骸鬱麓璧'
    '檸檬餃鰯鱈鮪鰤鰆鰈鯵鱒鮑蛤蕎麩饅飴鍮凛凜皓煌昊璃琥珀翡翠薔薇牡丹蒲萄葡蘭菫蜻蛉蟬蟻濱澤邊邉齋齊斎髙﨑塚德增黑緖'
    '躊躇顰蹙咄嗟嘘吻咳痒疼癌麻痺瘦膵腱齲齬齟絆繡刺繍絨毯綺麗瑞籤籠箒箪笥炬燵竈鑽鏃囁頷'
)


def jis(rows):
    for row in rows:
        for cell in range(1, 95):
            try:
                yield bytes([0xA0 + row, 0xA0 + cell]).decode('euc_jp')
            except UnicodeDecodeError:
                pass


def japanese():
    """Kana, symbols and JIS level 1, with the numbers, units and marks that Windows and Mac texts add."""
    chars = {*jis(range(1, 9)), *jis(range(16, 48)), *EXTRA}
    for first, last in [(0x2010, 0x203B), (0x2160, 0x217B), (0x2460, 0x2473), (0x3000, 0x30FF), (0x3380, 0x33DF), (0xFF01, 0xFFE6)]:
        chars.update(map(chr, range(first, last + 1)))
    return chars


# Full-width brackets carry half an em of air. The `palt` feature, which these fonts lack, takes it away.
OPENING, CLOSING = '（「『【〈《〔［｛', '）」』】〉》〕］｝'


def tighten_brackets(font):
    names = [[font.getBestCmap()[ord(char)] for char in brackets] for brackets in (OPENING, CLOSING)]
    half = font['head'].unitsPerEm // 2
    values = {}
    for name in [*names[0], *names[1]]:
        values[name] = ValueRecord()
        values[name].XPlacement = -half if name in names[0] else 0
        values[name].XAdvance = -half
    table = font['GPOS'].table
    lookup = otTables.Lookup()
    lookup.LookupType, lookup.LookupFlag = 1, 0
    lookup.SubTable = buildSinglePos(values, font.getReverseGlyphMap())
    lookup.SubTableCount = len(lookup.SubTable)
    table.LookupList.Lookup.append(lookup)
    record = otTables.FeatureRecord()
    record.FeatureTag, record.Feature = 'palt', otTables.Feature()
    record.Feature.FeatureParams, record.Feature.LookupListIndex = None, [len(table.LookupList.Lookup) - 1]
    table.FeatureList.FeatureRecord.append(record)
    for script in table.ScriptList.ScriptRecord:
        for language in [script.Script.DefaultLangSys, *(item.LangSys for item in script.Script.LangSysRecord)]:
            language.FeatureIndex.append(len(table.FeatureList.FeatureRecord) - 1)


def write(source, name, chars, family=None):
    options = subset.Options()
    options.flavor = 'woff2'
    options.hinting = False
    options.name_IDs = ['*']
    options.layout_features = ['kern', 'liga', 'locl', 'ccmp']
    options.drop_tables += ['vhea', 'vmtx', 'DSIG', 'BASE']
    font = subset.load_font(source, options)
    subsetter = subset.Subsetter(options)
    subsetter.populate(unicodes=map(ord, chars))
    subsetter.subset(font)
    if any(ord(char) in font.getBestCmap() for char in OPENING):
        tighten_brackets(font)
    if family:
        for record in font['name'].names:
            if record.nameID in (1, 3, 4, 6, 16, 25):
                record.string = family.replace(' ', '') if record.nameID in (3, 6, 25) else family
    path = os.path.join(OUT, name)
    subset.save_font(font, path, options)
    print(f'{name}: {len(font.getBestCmap())} characters, {os.path.getsize(path) / 1024:.0f} KB')


medium, bold, latin = sys.argv[1:4]
write(medium, 'zen-maru-gothic-500.woff2', japanese())
write(bold, 'zen-maru-gothic-700.woff2', japanese())
# "Quicksand" is a reserved font name, which a modified version must not carry.
write(latin, 'console-latin.woff2', map(chr, range(0x20, 0x7F)), family='Console Latin')
