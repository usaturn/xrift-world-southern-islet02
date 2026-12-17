// scripts/assets/render_stats.py が scripts/assets/stats.json から生成する。手で直さない。
// meanLinear: 色のテクスチャ（1k の組、無ければ 512）の画素を sRGB から線形に直した平均。lumLinear はその Rec.709 輝度
// roughMean・aoMean: ARM（ambientCG は AO・粗さ・高さの ARH）の G・R の平均（0〜1）
// rippleAngle: 法線の x・y の power spectrum（4〜60 周期/タイル）から求めた風紋の山の線の向き（rad、[−π/2, π/2)）。
//   +u（画像の右）から +v（画像の下、getImageData の行の順で詰めた配列テクスチャの v）へ測る。
//   rippleCyclesPerTile は 1 タイルあたりの風紋の数（波長 = 繰り返しの長さ / この値）
// models: GLB の色テクスチャ（512、岩は緑を灰色に寄せた後）の平均。UV の島の外の余白も含む

export const ASSET_STATS = {
  sand_dry: { meanLinear: [0.7685, 0.6291, 0.4435], lumLinear: 0.6453, roughMean: 0.5828, aoMean: 0.9775, rippleAngle: 0.0305, rippleCyclesPerTile: 12.0 },
  sand_wet: { meanLinear: [0.4049, 0.3731, 0.2682], lumLinear: 0.3723, roughMean: 0.5084, aoMean: 0.9713 },
  shells: { meanLinear: [0.2955, 0.2414, 0.1832], lumLinear: 0.2487, roughMean: 0.963, aoMean: 0.5438 },
  coral: { meanLinear: [0.341, 0.2142, 0.1138], lumLinear: 0.2339, roughMean: 0.7649, aoMean: 0.3536 },
  rock: { meanLinear: [0.0625, 0.0537, 0.04], lumLinear: 0.0546, roughMean: 0.8178, aoMean: 0.906 },
  palm_bark: { meanLinear: [0.3489, 0.2942, 0.2362], lumLinear: 0.3017, roughMean: 0.6987, aoMean: 0.9484 },
  wood: { meanLinear: [0.1514, 0.1271, 0.1004], lumLinear: 0.1303, roughMean: 0.5095, aoMean: 0.781 },
  models: {
    rock_a: { meanLinear: [0.1261, 0.0901, 0.0493], lumLinear: 0.0948 },
    rock_b: { meanLinear: [0.2273, 0.1792, 0.1095], lumLinear: 0.1844 },
    rock_c: { meanLinear: [0.0912, 0.0655, 0.0366], lumLinear: 0.0689 },
    driftwood: { meanLinear: [0.1462, 0.0939, 0.0493], lumLinear: 0.1018 },
    conch: { meanLinear: [0.4492, 0.2914, 0.2198], lumLinear: 0.3198 },
  },
} as const
