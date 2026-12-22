# lookaround-mesh

[English](#english) · [日本語](#状況)

Apple Look Around のパノラマごとに配信されている 3D メッシュ（`mt/7` ファイル）の解読記録とコード。
Decoding notes and code for the 3D meshes (`mt/7` files) that Apple Look Around serves with each panorama.

![Look Around のパノラマ（渋谷スクランブル交差点）](docs/images/lookaround.jpg)
*Look Around のパノラマ（渋谷スクランブル交差点）。mt/7 に入っている面の画像のうち、経度の帯 4 枚を横に並べたもの。 / A Look Around panorama at the Shibuya scramble crossing: the four longitude strips of face images stored in the mt/7 file, side by side.*

| | |
|---|---|
| ![ひがし茶屋街のメッシュ（通りの目線）](docs/images/mesh_street.jpg) | ![ひがし茶屋街のメッシュ（三角形の辺）](docs/images/mesh_wire.jpg) |
| 金沢・ひがし茶屋街。993 枚のパノラマのメッシュに面の画像を貼ったもの（通りの目線） / Higashi Chaya, Kanazawa: meshes of 993 panoramas, textured with their face images (street level) | 同じメッシュの三角形の辺 / The same mesh with its triangle edges |
| ![ひがし茶屋街のメッシュ（上から）](docs/images/mesh_overview.jpg) | ![渋谷のメッシュ](docs/images/mesh_shibuya.jpg) |
| 上から見たひがし茶屋街 / Higashi Chaya from above | 渋谷（2,050 枚）。奥行きは整数で刻まれていて、遠いビルの上部は破片状になる / Shibuya (2,050 panoramas). Depth is stored as an integer, so the upper floors of distant buildings break into shards |

Look Around のパノラマには、6 つの面（経度で 4 つに切った帯と、上下の帽子）それぞれについて小さなメッシュが付いている。形式は非公開で、Look Around を解析してきた [sk-zk/lookaround](https://github.com/sk-zk/lookaround) でも「容器を区画に切り分けるところまで、区画の中身のパーサはまだ無い」とされていた。ここでは頂点の座標まで、全層を解いた。

## 状況

| 層 | 状態 | 裏付け |
|---|---|---|
| 容器 `MCP4`（記録の表） | ✅ 解読 | 0x08 からの 20 記録が、8/8 のファイルですき間なく全体を覆う |
| パノラマの情報（MCP4 の種類 5） | 🟡 一部 | パノラマ id と ECEF 位置は 8/8 で一致。180 個の値は方位 2° ごとの 0〜100 の表を差分で詰めたもの（手元の 5,094 枚で累積が 0〜100 に収まる）。何の値かは未確定 |
| 圧縮（LZFSE） | ✅ 解読 | 48/48 のメッシュが宣言どおりの大きさに展開 |
| 小区画 `CHNK` の並び | ✅ 解読 | 種類 0・4・5・9・10・11。種類 10 の末尾は面の投影で、被覆タイルのレンズ投影と同じ値（48/48 で頂点が画像の範囲に収まる） |
| 位置の行列（局所 → 地心座標 ECEF） | ✅ 解読 | 回転が正規直交、パノラマ間の距離が GPS と 0.2 m 以内（8/8） |
| 接続情報（Edgebreaker の CLERS 文字列） | ✅ 解読 | 48/48 で三角形数・頂点数一致、向きの一貫した円盤状メッシュに復元 |
| 頂点の残差の詰め方（1 バイト＋例外表） | ✅ 解読 | 48/48 で例外表の長さが 0xff の数と一致 |
| 頂点の並び（軸ごと、Apple の頂点番号順） | ✅ 解読 | 最初の三角形の 3 頂点（生の値）の位置を 48/48 で当てる |
| 座標の組み立て（面の走査＋平行四辺形予測） | ✅ 解読 | 48/48 で全頂点が面の範囲に収まり、範囲が 8 枚で共通 |
| 座標の意味（経度・緯度・距離の逆数） | ✅ 解読 | 地面が平面でカメラ高 2.30〜2.32 m（8/8）。翌日の別走行のメッシュと地心座標で重なる（中央値 0.25 m、対照 4.5 m） |

つまり、各メッシュの三角形と頂点の地心座標（ECEF）がすべて得られる。未解読のまま残っているものは [docs/FORMAT.md](docs/FORMAT.md#未解読のまま残っているもの) の末尾にまとめた。

形式の詳細は [docs/FORMAT.md](docs/FORMAT.md)。

## 使い方

```bash
pip install -r requirements.txt
python scripts/fetch_samples.py    # samples/ にサンプル 8 枚の mt/7 を取る（Apple のサーバーから）
python scripts/check.py            # 解けている層の主張をすべて samples/ で検証
python -m pytest tests -q
```

サンプルの mt/7 は Apple のデータなのでリポジトリには入れていない。`fetch_samples.py` は `samples/neighbours.json` に書いた id の 8 枚を取り、2026-09 の時点ではここで検証したものとバイト単位で同じファイルが返る。

`scripts/check.py` の出力例（すべて OK になる）:

```
OK MCP4: 0x08 からの 20 記録がファイルをすき間なく覆う        8/8
OK 最初のループの長さ（文字列から計算）= V - Cの数          48/48
OK 復元: どの辺も 2 枚以下、向きが一貫                      48/48
OK 頂点: 例外表の長さ = 本体の 0xff の数                    48/48
OK 位置: パノラマ間の距離が GPS と 0.2 m 以内                8/8
...
```

コードから使う:

```python
import lookaround_mesh as lm

b = open("samples/pano0_mt7.bin", "rb").read()
for raw in lm.meshes(b):                 # 立方体の 6 面
    mat, nv, nf = lm.header(raw)         # 局所→ECEF の 4x4 行列、頂点数、三角形数
    s, boundary = lm.clers(raw)          # CLERS 文字列と境界の頂点数
    tris, gates, _ = lm.decode(s, boundary)   # 三角形（頂点番号の組）
    P = lm.decode_vertices(raw, tris, boundary)  # (V, 3): 経度・緯度 [mrad]、距離の逆数 w
    xyz = lm.to_ecef(raw, P)             # 地心座標 [m]（空の頂点 w = 0 は inf）
    # まとめて: tris, P = lm.face_mesh(raw)
```

OBJ に書き出す（パノラマの位置を原点にした東・北・上）:

```bash
python scripts/export_obj.py samples/pano0_mt7.bin pano0.obj --max-edge 3
```

色付きの点群（PLY）に書き出す。三角形の面に点をまき、面の画像から色を引き、複数のパノラマを 1 つにまとめる:

```bash
python scripts/export_ply.py samples/pano*_mt7.bin cloud.ply --spacing 0.1 --max-range 40
```

ほかの場所のパノラマを取ってきて、点群にし、ブラウザで見る:

```bash
python scripts/fetch_area.py 36.5722 136.6680 --radius 250 --out out/kanazawa
python scripts/export_ply.py out/kanazawa out/kanazawa.ply --spacing 0.1 --max-range 15 --jobs 12
python scripts/export_web.py out/kanazawa.ply out/web
python scripts/serve_web.py out/web 8000        # ブラウザで http://localhost:8000
```

メッシュのまま、面の画像を貼ってブラウザで見る:

```bash
python scripts/export_web_mesh.py out/kanazawa out/web_mesh --jobs 12
python scripts/serve_web.py out/web_mesh 8000
```

場所ごとに、それをいちばん正確に写すパノラマ（面上の 1 画素の大きさと奥行きの刻みで比べる）のメッシュだけを使う。

渋谷のように撮影の多い場所では、年をそろえて間引いてから取る（建て替えが多く、年をまたぐと建物が食い違う）。ビルが高いので距離の上限を広げる:

```bash
python scripts/fetch_area.py 35.6595 139.7005 --radius 250 --date 2026 --min-spacing 3 --out out/shibuya
python scripts/export_web_mesh.py out/shibuya out/web_shibuya --jobs 10 --max-range 50 --min-facing 0.15 --sky-range 30 --max-edge 4
```

奥行き（距離の逆数 w）は整数なので、距離 r での刻みは約 r² / 1000 m（50 m 先で 2.5 m）。高いビルの上部は粗く、破片のようになる。

パノラマから、ふつうのカメラで撮ったような画像を切り出す（方位・仰角・縦の画角を度で指定。`--zoom` で高解像度の面画像を取って使う）。メッシュの描画と同じ視点で並べると、写真とメッシュが 1 画素の精度で重なる:

```bash
python scripts/pano_view.py out/kanazawa/<id>_mt7.bin view.jpg --yaw 104 --pitch 0 --fov 60 --zoom 2
```

![写真とメッシュの比較（ひがし茶屋街）](docs/images/photo_vs_mesh.jpg)

ひがし茶屋街の本通りのパノラマ 1 枚について、高解像度の面画像から切り出した写真（左）と、993 枚分をまとめたメッシュを同じ位置・向き・画角で描画したもの（中）、その重ね合わせ（右）。メッシュの描画を上下左右にずらして写真との輪郭の強さの相関を測ると、3 方向とも最大はずれ (0, 0) px（1 px ≈ 0.06°）で、相関は 0.49〜0.56（20 px 以上ずらすと 0.09〜0.14）。違いは、空がないこと、軒下や植え込みなど奥行きが急に変わるところが崩れること、色が mt/7 の低解像度の画像から来ていてぼやけること。

ブラウザで Look Around を見る（地図の青い道をクリック → 360° のパノラマ、画面のクリックや ↑ / ↓・W / S で移動、撮影日の切り替え）:

```bash
pip install pillow pillow-heif
python web/server.py            # http://localhost:8780/
```

見た目と操作は、Web 版の Apple のマップの Look Around を実測した値に合わせてある（コードや画像は使わず、アイコンも自作）:

| 項目 | 値 |
|---|---|
| 画角 | 横 75° 固定（縦は画面の縦横比から決まる）。仰角は上 90°・下 45° まで |
| ドラッグ・ホイール | 押した所の景色が指に付いてくる量だけ回る。マウスでは慣性なし。ホイールも見回し |
| 移動の長さ | 675 ms + 29 ms/m（上限 6 秒）。両端で速さが 0 になる釣り鐘形（5 次式）。移動中に行き先を変えると、今の速さから続ける |
| 移動中の絵 | 続けて並ぶ 2 枚のパノラマの画面全体を、区間いっぱいかけて混ぜる。撮影位置を通るときは 1 枚だけになる |
| 移動の経路 | 行き先と同じ走行の撮影を、撮った順にたどる（途中で別の走行・別の車線へ移らない） |
| 移動中の向き | 進んだ距離に応じて道の向きへ寄せる（距離の定数 16 m、10 m 先の道の向き）。上下は、道の勾配との差が 4° 以内のときだけ勾配へ寄せる |
| 押した印 | 0.6 秒で直径 14 → 72 px に広がる輪 |
| 方位 | 北・東・南・西の 4 方向。いつも表示し、押すと北を向く |
| 小窓 | 左下に 453×302 px。地図には今の位置と向きの印 |
| 色 | 面の画像は Display P3 なので、シェーダーで sRGB に変換する |

Apple にあってここにないもの: 通りや店の名前のラベル（意図して付けていない）、Apple の地図（代わりに OpenStreetMap）。Apple の動作を確かめられず独自に決めたもの: ← / → を押し続けたときの回転、Ctrl + ホイールとピンチのズーム、縦長の画面の画角、約 130 m を超える移動の長さ。

移動中の描き方（既定）は、録画した Apple の画面を 1 コマずつ測って合わせた:

- 重ね方: 今の区間の両端のパノラマを別々に描き、画面全体を S 字の割合で混ぜる。画素ごとの選別も放射状のぶれもしない。画像の座標は頂点から補間せず、画素ごとに投影の式で求める（白線が波打たない）。
- 経路: `/api/path` に行き先の撮影時刻 `t1` を渡すと、行き先と同じ走行を撮影順にたどる。同じ走行でつながらないときだけ、下に書いたグラフの経路を使う。
- 待ち方: 次の 1 枚が遅れていても、読めているいちばん先の 1 枚から 30 m までは全速で進む。それより先は全速の 25 % で進みながら待つ（1 枚 1.5 秒まで）。遅れて届いた 1 枚も、通り過ぎていなければ使う。30 m より遠い 1 枚へは、手前に読み込み中のものがある間は溶かし始めない。
- 鮮明にする面: 途中のパノラマは、そこを通るときの道の向きの正面 1 面を選ぶ（曲がり角の先も鮮明になる）。サーバーの先取りも同じ。
- コマ落ちを防ぐ工夫: 描画先にステンシルを付けない（付けると 1 枚あたり約 17 ms 余計にかかった）。大きい画像は 1 枚ずつ展開し、GPU へは 1 コマに 512 行ずつ送る。行き先の鮮明な画像は減速に入ってから取る。

以前の重ね方も確認用に残してある。`?score` は画素ごとの品質スコアで 4 枚を合成する方式、`?legacy` はステンシルで重ねる方式。次の段落のうち、スコアと放射状のぶれの説明は、この以前の方式のもの。

サーバーは Apple の URL の署名と HEIC → JPEG の変換だけをする（`/api/nearest`、`/api/pano/<id>/<build_id>`、`/api/face/...`）。面の向き（種類 0 の行列）と投影（種類 10）を返し、ブラウザのシェーダーが 6 面の画像を視線ごとに直接引く。止まっているときはメッシュを使わない。移動用のメッシュからは、奥行きの段差で引き伸ばされた三角形と、隣の面との重なり（各頂点をいちばん中心寄りに写す面の担当とする）を除き、抜けた所は途中や隣のパノラマのメッシュがステンシルで埋める。カメラは途中のパノラマを通る曲線（Catmull-Rom）で動き、撮影位置の近くではメッシュを薄くしてパノラマそのものに戻すので、動き出しと到着で見た目が跳ばない。押したらすぐ動き出し（行き先の位置は緯度経度から見積もり、読み込めたら正確な位置へ寄せる）、途中のパノラマは進む方向の面だけを 2 枚ずつ読み、読み込めたものから描画に加える（もう通り過ぎたもの・カメラの 8 m 以内のものは加えない）。まだ読めていない途中のパノラマや行き先の手前では減速して待つ。行き先は情報が届いた直後に、見ている向きの面をズーム 3 で、残りの面をズーム 7 で取る（同じ面を二重に取らない）。向かい直したら、前の移動でまだ読み終わっていない物は取り消す。メッシュの画素は、水平でない面で、撮影位置から斜めに見えていて（面とのなす角が約 24° 未満）、しかも撮影位置から見た向きと今のカメラから見た向きが 35° 以上違うときだけ描かず、ほかのパノラマのメッシュに任せる（ガードレールや人・車の横が引き伸ばされるのを防ぎつつ、足元の路面は抜かない）。`?score` では、Apple の特許 US11099722 と同じ考え方で、近くのパノラマ 4 枚のメッシュを別々に描き、画素ごとの品質スコア（引き伸ばし・拡大・見る向きのずれ・撮影位置からの距離）の 12 乗の重みで合成する（`?legacy` は上のステンシルの重ね方）。途中のパノラマは、始点と行き先を結ぶ高さから 3 m 以上ずれる物（高架の上の道など）は使わない。Apple と同じく、経路は道に沿って曲がり、進む向きを見ていれば（±60°）10 m 先の道の向きへ視線も曲げる。途中のパノラマを待つ間も止まらずに全速の 25 % で進み、止まるのは行き先が届いていないときだけ。画面を押した移動先は、押した地面と標高が 8 m 以内のパノラマから選ぶ（`/api/nearest` の `alt`。経路のグラフも標高が大きく違う 2 枚はつながない）。読み込み: 画面を押すと `/api/nearest?warm=1&yaw=..` の時点でサーバーが行き先の mt/7・メッシュ・見ている向きの面のズーム 3 を Apple へ取りに行く。行き先は `/api/travel?full=1&yaw=..` の 1 本（情報・メッシュ・ズーム 7 の 6 面）、ズーム 3 などの複数の面は `/api/faces?z=..&f=..` の 1 本で受け取る（ブラウザの同時接続 6 本を途中のパノラマに空ける）。メッシュの組み立て（Edgebreaker の頂点の解読）はサーバーの別プロセスで並べて行う。止まっている間は、見ている向きの隣を先に先読みし、サーバーには周りの被覆タイル（`/api/warm`）と見ている向きの 40 m・80 m 先のパノラマを準備させる。合成は候補ごとの奥行き（深度テクスチャ）も見て、手前によい面があるのに奥を見通している候補を弱める（透けの解消）。候補の画面は MSAA。画像が細かいものに替わるときは 160 ms かけて混ぜる。速く進んでいる間だけ進む先を中心にごく弱い放射状のぶれを掛ける。移動中に向かい直すと、450 ms の間は前の移動の続きを混ぜ、今の速さから新しい移動を始める（位置・速さ・向きが途切れない）。経路の角は Chaikin で少し丸める。止まった状態からの発進は、最初の途中のパノラマ（または最初の 30 m のどれか）が届くまで最大 1 秒待つ（出発点の 1 枚だけで歩道橋や木の下へ入ると引き伸ばされる）。水平でない面は、撮影位置より近くで見るほど・カメラの 4 m 以内ほど強くスコアを下げる。経路は連続して撮った 2 枚（5 秒以内）を優先し、別の周回（10 秒以上離れた撮影）へ乗り移る辺を 8 倍重くしたうえ、前後が同じ走行なのに 1 枚だけ別の周回の途中は除く。画面を押したときの文字は 0.8 秒以上かかったときだけ出す。ダブルクリックは 1 回の移動として扱う（ズームしない）。移動中のくっきり感: 途中のパノラマは届いた時点で前方 10 m 以上にあれば、見ている向きの正面 1 面をズーム 4（1104×944。ズーム 7 の約 2.8 倍の細かさ）に 3 本ずつ替える。サーバーも `/api/path?..&yaw=..` を受けた時点で同じ面を先に取る。止まっている間は正面の近い 3 枚の正面 2 面と地面をズーム 4 まで先読みする（動き出したら取り消す）。合成のスコアには面の細かさの重み（ズーム 3 以下 1.0、4 は 0.85、5 以上 0.55）を掛け、SCORE_P は 6.5。放射状のぶれは 22 m/s から掛け、進む先のまわり（画面の約 2 割）はぶらさない。到着後の鮮明化の進み具合は表示しない（取れなかったときだけ知らせる）。引き伸ばし域は NAVER の거리뷰と同じく消さずにぼかす: メッシュは引き伸ばされた三角形も残したもの（`?wt=1`。遠い空のリボンと面どうしの重なりだけ除く）を使い、撮影位置からほぼ真横に見えていた面（cos 0.08〜0.16）は画像を最大 5.5 段粗いミップマップで引く。スコアは下げたままなので、他のパノラマにきれいな画素があればそちらが勝ち、なければぼけた色で埋まる（穴や鋭い筋にならない）。URL に `?stretch=hide` を付けると従来どおりサーバーで除く。途中のパノラマの選び方と細かさは Apple の HAR に合わせた: 間隔はゆっくり動く両端で細かく（4 m 以上）、端から 25 m かけて中ほどの間隔（経路長 / 7、10〜20 m）へ広げる。多すぎるときは両端の 3 枚を残して中ほどを間引く（最大 20 枚）。正面の面は、最初の 2 枚と最後の 2 枚をズーム 3、中ほどをズーム 4 にする（サーバーの先取りも同じ）。移動中に別の場所を押すと、止まらずにそちらへ向かい直す。移動のときは `/api/mesh/<id>/<build_id>.bin`（面ごとの三角形を東・北・上 [m] で、空は除く）に今と次のパノラマの面の画像を貼り、カメラを動かしながら 2 つの描画を重ねて入れ替える。読み込みの順番は Apple のマップ（Web 版）に合わせた: 隣のパノラマは m/7（mt/7 から面の画像を除いたもの）といちばん粗い面の画像（ズーム 7。mt/7 の中の画像と同一）を先読みし、移動の直前に進む方向の帯の面と地面の面だけズーム 3、着いたら 6 面すべてを選んだ画質（既定 2）で取る。地図の青い線は被覆タイル（z17）の撮影位置を、同じ走行どうし（4 秒・25 m 以内）でつないだもの（`/api/coverage/<x>/<y>`、地図の z15 以上）。取ったものは `out/web_cache` に残る。

点群を学習なしで 3D Gaussian Splatting の形にする（面に沿った平たいガウス。Inria 形式の PLY なので SuperSplat などでも開ける）:

```bash
python scripts/export_splat.py out/street_crop.ply out/splat_street
python scripts/serve_web.py out/splat_street 8000
```

## 構成

```
lookaround_mesh/    解けている層のライブラリ
  container.py      MCP4、LZFSE、CHNK、行列と頂点数
  edgebreaker.py    CLERS 文字列から三角形を復元
  vertices.py       頂点の値、頂点番号、座標の組み立て、ECEF への変換
  fetch.py          mt/7 の取得
scripts/check.py    すべての主張の検証
scripts/fetch_samples.py
scripts/export_obj.py    OBJ に書き出す
scripts/export_ply.py    色付きの点群を PLY に書き出す
scripts/fetch_area.py    ある地点のまわりの mt/7 をまとめて取る
scripts/export_web.py    点群をブラウザ用（three.js）に変換する
scripts/export_web_mesh.py  メッシュを画像付きでブラウザ用に変換する
scripts/export_splat.py  点群を学習なしで 3DGS の形にする
scripts/pano_view.py     パノラマからふつうのカメラの画像を切り出す
scripts/serve_web.py     その出力を手元で配る
experiments/        座標復元の探索で使った初期のスクリプト（docs/HYPOTHESES.md）
samples/            渋谷スクランブル交差点のパノラマ 8 枚の一覧（mt/7 は fetch_samples.py で取る）
docs/
```

## サンプル

渋谷スクランブル交差点（35.6595, 139.7005）の Look Around パノラマ 8 枚:

- 中心（id 14755389547370281509、2026-04-21 の車載撮影）と、同じ走行で 4.5 m 間隔の 5 枚
- 翌日（2026-04-22）の別走行で、中心から 1.7 m と 3.3 m の 2 枚

別走行の 2 枚は同じ建物を別の位置から見ているので、座標の解読が正しければ、両者のメッシュは地心座標で重なるはず。これを座標復元の判定基準にし、満たした（docs/FORMAT.md の「検証」）。

## 注意: データの扱い

Look Around のデータ（mt/7 ファイル、面の画像）は Apple の著作物。このリポジトリにはサンプルの mt/7 を入れておらず、`scripts/fetch_samples.py` で各自取る。`docs/images/` の画像は、解読の結果を示すために Look Around のデータから作ったもので、Apple の画像を含み、このリポジトリのライセンス（MIT）の対象外（[samples/NOTICE.md](samples/NOTICE.md)）。Apple Maps のデータをこの形で取り出すことは Apple の利用規約に抵触しうる。取り出したデータを再配布しないこと。

## 先行研究

- [sk-zk/streetlevel](https://github.com/sk-zk/streetlevel) — Look Around の取得と認証。`fetch.py` はその `Authenticator` を使う。
- [sk-zk/lookaround](https://github.com/sk-zk/lookaround) — `mt/7` の取得と MCP4 の区画分け。
- [retroplasma/flyover-reverse-engineering](https://github.com/retroplasma/flyover-reverse-engineering) — Apple Flyover の C3M 形式の Edgebreaker 変種。頂点番号の振り方と面の走査は同じ系統で、座標の組み立てを解く手がかりになった。

## ライセンス

コードは MIT（[LICENSE](LICENSE)）。`docs/images/` の画像と、取得した Look Around のデータは含まない。

---

## English

### Status

Every layer needed for the geometry is decoded, down to vertex coordinates (a few fields are still unknown; see the end of FORMAT.md). Look Around panoramas carry one small mesh per face (the panorama is split into four longitude strips plus top and bottom caps). The format is undocumented; [sk-zk/lookaround](https://github.com/sk-zk/lookaround) splits the container into chunks but had no parser for their contents.

| Layer | State | Evidence |
|---|---|---|
| Container `MCP4` (record table) | ✅ decoded | 20 records, with the table starting at 0x08, tile the whole file without gaps (8/8 files) |
| Panorama info (MCP4 record type 5) | 🟡 partly | Panorama id and ECEF position match (8/8). The 180 values are a delta-encoded 0–100 profile in 2° azimuth steps (the running sum stays in 0–100 in 5,094 local files); what it measures is still unknown |
| Compression (LZFSE) | ✅ decoded | 48/48 meshes inflate to their declared size |
| `CHNK` sub-chunks | ✅ decoded | Types 0, 4, 5, 9, 10, 11. The tail of type 10 is the face projection, equal to the coverage tile's lens projection (vertices fit the image range, 48/48) |
| Placement matrix (local → Earth-centred ECEF) | ✅ decoded | Rotation is orthonormal; distances between panoramas agree with GPS within 0.2 m (8/8) |
| Connectivity (Edgebreaker CLERS string) | ✅ decoded | Triangle and vertex counts match (48/48); rebuilds consistently oriented disc-shaped meshes |
| Residual packing (1 byte + escape table) | ✅ decoded | Escape table length equals the number of 0xff bytes (48/48) |
| Vertex order (per axis, in Apple's vertex numbering) | ✅ decoded | Predicts the raw values of the first triangle's three vertices (48/48) |
| Coordinate reconstruction (face traversal + parallelogram prediction) | ✅ decoded | All vertices fall inside the face's range, and the ranges agree across all 8 panoramas (48/48) |
| Coordinate meaning (longitude, latitude, inverse distance) | ✅ decoded | The ground is flat with a camera height of 2.30–2.32 m (8/8); meshes from a different drive on the next day overlap in ECEF (median 0.25 m, control 4.5 m) |

So every mesh yields its triangles and the ECEF coordinates of its vertices. Format details (in Japanese): [docs/FORMAT.md](docs/FORMAT.md).

In short, a vertex is (u, v, w): u is longitude and v is latitude in milliradians (v grows downwards), and w is inverse distance, so the distance is r = 1000 / w metres (w = 0 is the sky). w is an integer, so the depth step at distance r is about r² / 1000 m (0.4 m at 20 m, 2.5 m at 50 m). Each face image covers exactly the angular range of its mesh, so (u, v) maps straight to image pixels.

### Usage

```bash
pip install -r requirements.txt
python scripts/fetch_samples.py    # fetch the 8 sample mt/7 files into samples/ (from Apple's servers)
python scripts/check.py            # verify every claim above against samples/
python -m pytest tests -q
```

The sample mt/7 files are Apple's data, so they are not in the repository. `fetch_samples.py` fetches the 8 ids listed in `samples/neighbours.json`; as of 2026-09 the server returns files byte-identical to the ones verified here.

From code:

```python
import lookaround_mesh as lm

b = open("samples/pano0_mt7.bin", "rb").read()
for raw in lm.meshes(b):                 # the six faces
    mat, nv, nf = lm.header(raw)         # local→ECEF 4x4 matrix, vertex count, triangle count
    s, boundary = lm.clers(raw)          # CLERS string and boundary vertex count
    tris, gates, _ = lm.decode(s, boundary)   # triangles (vertex index triples)
    P = lm.decode_vertices(raw, tris, boundary)  # (V, 3): longitude, latitude [mrad], inverse distance w
    xyz = lm.to_ecef(raw, P)             # ECEF [m] (sky vertices with w = 0 become inf)
    # all at once: tris, P = lm.face_mesh(raw)
```

Export to OBJ (east/north/up, with the panorama at the origin):

```bash
python scripts/export_obj.py samples/pano0_mt7.bin pano0.obj --max-edge 3
```

Export a coloured point cloud (PLY): points are scattered over the triangles, coloured from the face images, and several panoramas are merged:

```bash
python scripts/export_ply.py samples/pano*_mt7.bin cloud.ply --spacing 0.1 --max-range 40
```

Fetch panoramas around another place, turn them into a point cloud, and view it in the browser:

```bash
python scripts/fetch_area.py 36.5722 136.6680 --radius 250 --out out/kanazawa
python scripts/export_ply.py out/kanazawa out/kanazawa.ply --spacing 0.1 --max-range 15 --jobs 12
python scripts/export_web.py out/kanazawa.ply out/web
python scripts/serve_web.py out/web 8000        # open http://localhost:8000
```

View the textured meshes in the browser (the pictures above). For each spot, only the mesh of the panorama that captures it most accurately is kept (judged by the size of one image pixel on the surface combined with the depth step):

```bash
python scripts/export_web_mesh.py out/kanazawa out/web_mesh --jobs 12
python scripts/serve_web.py out/web_mesh 8000
```

In heavily captured places such as Shibuya, keep one year and thin the panoramas out before fetching (buildings change often, so mixing years makes them disagree), and allow a longer range for the tall buildings:

```bash
python scripts/fetch_area.py 35.6595 139.7005 --radius 250 --date 2026 --min-spacing 3 --out out/shibuya
python scripts/export_web_mesh.py out/shibuya out/web_shibuya --jobs 10 --max-range 50 --min-facing 0.15 --sky-range 30 --max-edge 4
```

Cut an ordinary camera view out of a panorama (heading, pitch and vertical field of view in degrees; `--zoom` fetches and uses the high-resolution face images). Rendered from the same viewpoint, the mesh lines up with the photo to the pixel:

```bash
python scripts/pano_view.py out/kanazawa/<id>_mt7.bin view.jpg --yaw 104 --pitch 0 --fov 60 --zoom 2
```

![Photo vs. mesh at Higashi Chaya](docs/images/photo_vs_mesh.jpg)

For one panorama on the main street of Higashi Chaya: the photo cut out of the high-resolution face images (left), the merged mesh of 993 panoramas rendered from the same position, heading and field of view (middle), and the two overlaid (right). Shifting the mesh render around and correlating edge strength with the photo, the best match is at (0, 0) px in all three views (1 px ≈ 0.06°), with correlation 0.49–0.56 (0.09–0.14 when shifted by 20 px or more). The differences: there is no sky, depth discontinuities such as eaves and shrubs break up, and the colours are blurry because they come from the low-resolution images in mt/7.

Turn a point cloud into 3D Gaussian Splatting without training (flat Gaussians aligned with the surface; an Inria-format PLY that SuperSplat and similar viewers can open):

```bash
python scripts/export_splat.py out/street_crop.ply out/splat_street
python scripts/serve_web.py out/splat_street 8000
```

### Layout

```
lookaround_mesh/    library for the decoded layers
  container.py      MCP4, LZFSE, CHNK, matrix and counts
  edgebreaker.py    triangles from the CLERS string
  vertices.py       vertex values, vertex numbering, coordinate reconstruction, ECEF
  fetch.py          fetching mt/7
scripts/check.py    verification of every claim
scripts/fetch_samples.py
scripts/export_obj.py       export to OBJ
scripts/export_ply.py       export a coloured point cloud to PLY
scripts/fetch_area.py       fetch the mt/7 files around a place
scripts/export_web.py       point cloud for the browser (three.js)
scripts/export_web_mesh.py  textured meshes for the browser
scripts/export_splat.py     point cloud to 3DGS without training
scripts/pano_view.py        ordinary camera views cut out of a panorama
scripts/serve_web.py        serve those outputs locally
experiments/        early scripts from the search for the coordinate layer (docs/HYPOTHESES.md)
samples/            list of 8 panoramas at the Shibuya scramble crossing (fetch the mt/7 files with fetch_samples.py)
docs/
```

### Samples

Eight Look Around panoramas at the Shibuya scramble crossing (35.6595, 139.7005):

- the centre one (id 14755389547370281509, a car capture on 2026-04-21) and five more from the same drive, 4.5 m apart
- two from a different drive on the next day (2026-04-22), 1.7 m and 3.3 m from the centre

The two from the other drive see the same buildings from other positions, so if the coordinates are decoded correctly their meshes must overlap in ECEF. That was the acceptance test for the coordinate layer, and it passes (docs/FORMAT.md, section 検証).

### Notice: data

Look Around data (mt/7 files, face images) is Apple's copyrighted material. The sample mt/7 files are not included; fetch them yourself with `scripts/fetch_samples.py`. The pictures in `docs/images/` were made from Look Around data to illustrate the results; they contain Apple imagery and are not covered by this repository's licence (MIT) ([samples/NOTICE.md](samples/NOTICE.md)). Extracting Apple Maps data this way may violate Apple's terms of service. Do not redistribute the data you extract.

### Prior work

- [sk-zk/streetlevel](https://github.com/sk-zk/streetlevel) — fetching and authentication for Look Around. `fetch.py` uses its `Authenticator`.
- [sk-zk/lookaround](https://github.com/sk-zk/lookaround) — fetching `mt/7` and splitting MCP4 into chunks.
- [retroplasma/flyover-reverse-engineering](https://github.com/retroplasma/flyover-reverse-engineering) — the Edgebreaker variant in Apple Flyover's C3M format. Its vertex numbering and face traversal belong to the same family and were the key to reconstructing the coordinates.

### Licence

Code: MIT ([LICENSE](LICENSE)). The pictures in `docs/images/` and any fetched Look Around data are not included.
