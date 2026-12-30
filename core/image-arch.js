/**
 * 本地 ComfyUI 的「模型架构」注册表。
 *
 * 为什么需要这张表：以前工坊只认 SDXL 一种（buildSdxlGraph 写死 CheckpointLoaderSimple
 * + EmptyLatentImage + KSampler）。2026-11-08 装进 FLUX.2 / Qwen-Image / Qwen-Image-Edit /
 * Z-Image / Anima / NewBie / SD3.5 之后，每种架构的加载器、文本编码器、latent 节点、
 * 采样参数都不一样 —— 用 SDXL 的图去跑 FLUX 会直接报错，或者更糟：能跑但出鬼图。
 *
 * 这张表把「文件 → 架构 → 工作流」这条链写死成数据，新增模型只要加一条。
 *
 * 数据来源：D:/ComfyUI/venv/Lib/site-packages/comfyui_workflow_templates_json/templates/
 * 里的官方模板（image_z_image_turbo_int8.json / image_flux2_klein_text_to_image.json /
 * image_qwen_image.json / image-qwen_image_edit_2511_lora_inflation.json /
 * image_newbieimage_exp0_1-t2i.json / image_anima_base_v1.json），不是凭记忆猜的。
 */

/**
 * 每种架构的节点连法。
 *
 * 字段说明：
 *   unet       主模型加载器：'checkpoint' 走 CheckpointLoaderSimple，
 *              'unet' 走 UNETLoader（diffusion_models 目录，.safetensors），
 *              'gguf' 走 UnetLoaderGGUF（需要 ComfyUI-GGUF 节点，本机已装）
 *   clip       { loader, files, type }：loader 是 CLIPLoader / DualCLIPLoader / TripleCLIPLoader
 *   vae        VAE 文件名（在 vae/ 目录）
 *   latent     latent 节点类型 + 尺寸步长
 *   sampling   ModelSampling* 节点与 shift（不同架构差很多，写错画质会塌）
 *   steps/cfg/ sampler/scheduler  默认采样参数
 *   negative   是否支持负面提示词（蒸馏/流匹配模型多数不支持）
 */
export const ARCHITECTURES = {
  // ---------------------------------------------------------------- SDXL 家族
  // 老五位 + Pony 都是这一类，单文件 all-in-one，最省事。
  // （Illustrious 已于 2026-11-08 按用户要求移除）
  sdxl: {
    label: 'SDXL',
    unet: 'checkpoint',
    clip: null, // 单文件自带
    vae: null, // 单文件自带
    latent: { node: 'EmptyLatentImage', step: 8 },
    sampling: null,
    steps: 28,
    cfg: 5,
    sampler: 'euler_ancestral',
    scheduler: 'normal',
    negative: true,
    // 没有图片输入口（ControlNet / IP-Adapter 是另接的，不算模型槽位）
    maxRefs: 0,
    note: '单文件 all-in-one，768 以上会开始重复出人',
  },

  // ---------------------------------------------------------------- SD3.5
  // Comfy-Org 的目标：sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors 是单文件，
  // 自带 clip_g / clip_l / t5 / vae，所以仍然走 CheckpointLoaderSimple。
  sd35: {
    label: 'SD3.5',
    unet: 'checkpoint',
    clip: null,
    vae: null,
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: null,
    steps: 28,
    cfg: 4.5,
    sampler: 'euler',
    scheduler: 'simple',
    negative: true,
    // SD3.5 没有图片输入口（img2img 走 VAEEncode 那条通用路，不算参考图槽位）
    maxRefs: 0,
    note: '单文件 all-in-one（含三个文本编码器）',
  },

  // ---------------------------------------------------------------- FLUX.2 Klein 4B
  // 官方模板 image_flux2_klein_text_to_image.json：
  //   UNETLoader(flux-2-klein-4b) + CLIPLoader(qwen_3_4b, 'flux2') + VAELoader(flux2-vae)
  //   EmptyFlux2LatentImage → SamplerCustomAdvanced(euler + Flux2Scheduler + CFGGuider)
  // 编辑模板 image_flux2_klein_image_edit_4b_distilled.json 用的是**同一个主模型**，
  // 只是把参考图经 VAEEncode 后塞进 ReferenceLatent 挂到正/负条件上，
  // **起始 latent 仍然是空 latent**（不是 img2img 那种「底图当起点」）。
  // 所以这里 editMode 标成 referenceLatent，和 Qwen-Edit 的 initLatent 区分开 ——
  // 两者混用会出「参考图被当底图」的怪结果。
  flux2: {
    label: 'FLUX.2',
    unet: 'unet',
    clip: { loader: 'CLIPLoader', files: ['qwen_3_4b_fp4_flux2.safetensors'], type: 'flux2' },
    vae: 'flux2-vae.safetensors',
    latent: { node: 'EmptyFlux2LatentImage', step: 16 },
    sampling: null, // Flux2Scheduler 自己算 sigmas
    steps: 4,
    cfg: 1,
    sampler: 'euler',
    scheduler: 'flux2', // 特殊：用 Flux2Scheduler 节点算 sigmas，不是普通 scheduler 字符串
    negative: false,
    customAdvanced: true, // 需要 SamplerCustomAdvanced 而不是 KSampler
    editMode: 'referenceLatent', // 参考图走 ReferenceLatent，不动起始 latent
    // ReferenceLatent 是「往条件上追加一个参考 latent」，理论上能一直链下去；
    // 10 是画质开始互相打架之前的实用上限（官方多图编辑模板最多示范到 10 张）。
    maxRefs: 10,
    note: '蒸馏版 4 步 CFG=1；同一份权重既能文生图也能参考改图',
  },

  // ---------------------------------------------------------------- FLUX.1 Kontext dev 12B
  // 官方模板 flux_kontext_dev_basic.json（definitions.subgraphs[0]）：
  //   UNETLoader(flux1-dev-kontext_fp8_scaled) + DualCLIPLoader(clip_l, t5xxl, 'flux')
  //   + VAELoader(ae) + CLIPTextEncode + FluxGuidance(2.5) + ReferenceLatent
  //   + VAEEncode(参考图) + KSampler(20 步 / cfg1 / euler / simple)
  // 与 FLUX.2 的关键差别：Kontext 编辑时**起始 latent 就是 VAEEncode 过的参考图**
  // （FLUX.2 是空 latent + ReferenceLatent 挂条件上）。所以 editMode 标成
  // kontextInitLatent，image-graph.js 里走单独分支。
  // 注意：只吃英文提示词、dev 权重非商用；纯文字出图时起始 latent 用空 latent。
  flux1kontext: {
    label: 'FLUX.1 Kontext',
    unet: 'unet',
    clip: { loader: 'DualCLIPLoader', files: ['clip_l.safetensors', 't5xxl_fp8_e4m3fn_scaled.safetensors'], type: 'flux' },
    vae: 'ae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: null,
    steps: 20,
    cfg: 1,
    sampler: 'euler',
    scheduler: 'simple',
    negative: false,
    guidance: 2.5, // FluxGuidance 节点
    editMode: 'kontextInitLatent', // 参考图 VAEEncode 当起始 latent，同时挂 ReferenceLatent
    // 它把参考图当**起始 latent**，起始 latent 只有一份，所以只能吃 1 张。
    maxRefs: 1,
    note: '12B 带图改图保人物不变；只吃英文、dev 权重非商用；8G 卡靠 CPU 卸载，慢',
  },

  // ---------------------------------------------------------------- Qwen-Image
  // 官方模板 image_qwen_image.json：
  //   UNETLoader(qwen_image_fp8) + CLIPLoader(qwen_2.5_vl_7b, 'qwen_image') + VAELoader
  //   EmptySD3LatentImage + ModelSamplingAuraFlow(3.1) + KSampler(euler/simple)
  qwen: {
    label: 'Qwen-Image',
    unet: 'gguf',
    clip: { loader: 'CLIPLoader', files: ['qwen_2.5_vl_7b_fp8_scaled.safetensors'], type: 'qwen_image' },
    vae: 'qwen_image_vae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: { node: 'ModelSamplingAuraFlow', shift: 3.1 },
    steps: 20,
    cfg: 2.5,
    sampler: 'euler',
    scheduler: 'simple',
    negative: true,
    // Qwen-Image 基础版是纯文生图，参考图只能走 img2img 那条通用路
    maxRefs: 0,
    note: '中文文字最强；20B 模型，8G 卡靠 CPU 卸载，慢',
  },

  // ---------------------------------------------------------------- Qwen-Image-Edit 2511
  // 官方模板 image-qwen_image_edit_2511_lora_inflation.json：
  //   TextEncodeQwenImageEditPlus 吃参考图，VAEEncode 编原图，其余同 Qwen-Image
  qwenEdit: {
    label: 'Qwen-Image-Edit',
    unet: 'gguf',
    clip: { loader: 'CLIPLoader', files: ['qwen_2.5_vl_7b_fp8_scaled.safetensors'], type: 'qwen_image' },
    vae: 'qwen_image_vae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: { node: 'ModelSamplingAuraFlow', shift: 3.1 },
    steps: 20,
    cfg: 2.5,
    sampler: 'euler',
    scheduler: 'simple',
    negative: true,
    needsRef: true, // 编辑时用 TextEncodeQwenImageEditPlus 吃参考图
    editMode: 'initLatent', // 参考图同时当起始 latent（和 FLUX.2 的 referenceLatent 不同）
    // TextEncodeQwenImageEditPlus 只有 image1/2/3 三个口（image-graph.js:376 也是这么接的）
    maxRefs: 3,
    note: '参考编辑主力：转视角 / 换装保持同一张脸；不传图也能纯文字出图',
  },

  // ---------------------------------------------------------------- Z-Image-Turbo
  // 官方模板 image_z_image_turbo_int8.json（子图内部）：
  //   UNETLoader(z_image_turbo_int8) + CLIPLoader(qwen_3_4b_fp8, 'lumina2') + VAELoader(ae)
  //   EmptySD3LatentImage + ModelSamplingAuraFlow(3) + KSampler(res_multistep/simple, 8步 CFG=1)
  // 注意 clip type 是 lumina2 不是 z_image —— 这是最容易写错的地方。
  // 2026-11-11：与下面的 zimageGguf 是同一个模型的两种权重格式（int8 safetensors / q4 gguf）。
  // 采样参数完全一致；Fun ControlNet Union 2.1 是 UNET 上的 ModelPatch，两种格式通用。
  zimage: {
    label: 'Z-Image',
    unet: 'unet',
    clip: { loader: 'CLIPLoader', files: ['qwen_3_4b_fp8_mixed.safetensors'], type: 'lumina2' },
    vae: 'z_image_ae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: { node: 'ModelSamplingAuraFlow', shift: 3 },
    steps: 8,
    cfg: 1,
    sampler: 'res_multistep',
    scheduler: 'simple',
    negative: false,
    // Z-Image 没有参考图输入口；Fun ControlNet 是另挂的控制图，不算模型槽位
    maxRefs: 0,
    note: '8 步出图，中文提示词理解好',
  },

  // ---------------------------------------------------------------- Z-Image-Turbo（GGUF）
  // 2026-11-10 装：gguf-org/z-image-gguf 的 Q4_K_M 主模型（4.5GB），8G 卡友好。
  // 本机实测（D:/ComfyUI 0.43.0，1024x1024，8 步）出图正常：
  //   UnetLoaderGGUF(z-image-turbo-q4_k_m.gguf)
  //   + CLIPLoader(qwen_3_4b_fp8_mixed.safetensors, 'lumina2')
  //   + VAELoader(ae.safetensors) + EmptySD3LatentImage
  //   + ModelSamplingAuraFlow(3) + KSampler(res_multistep/simple, 8 步 CFG=1)
  // 采样本身 16 秒；冷启动约 180 秒几乎全是从硬盘加载 4.4GB 主模型 + 5.3GB 文本编码器。
  //
  // 两个坑（本机踩过，别改回去）：
  //   · gguf-org 那套全 GGUF 工作流用的是 LoaderGGUF / VaeGGUF / ClipLoaderGGUF，
  //     本机 ComfyUI-GGUF 只注册了 UnetLoaderGGUF / CLIPLoaderGGUF，没有 VaeGGUF，
  //     那套工作流在本机打不开 → 所以走「GGUF 主模型 + safetensors 文本编码器/VAE」混合。
  //   · qwen3_4b_f32-q4_0.gguf 用 CLIPLoaderGGUF 加载会报
  //     "This gguf file is incompatible with llama.cpp" —— 老版 ComfyUI-GGUF 读不了
  //     这个文本编码器 GGUF，用现成的 qwen_3_4b_fp8_mixed.safetensors 代替。
  zimageGguf: {
    label: 'Z-Image Turbo（GGUF · 8G 卡）',
    unet: 'gguf',
    clip: { loader: 'CLIPLoader', files: ['qwen_3_4b_fp8_mixed.safetensors'], type: 'lumina2' },
    vae: 'ae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: { node: 'ModelSamplingAuraFlow', shift: 3 },
    steps: 8,
    cfg: 1,
    sampler: 'res_multistep',
    scheduler: 'simple',
    negative: false,
    maxRefs: 0,
    note: '8 步出图，中文提示词理解好；GGUF 主模型省显存，写实人像强',
  },

  // ---------------------------------------------------------------- Anima
  // 官方模板 image_anima_base_v1.json：
  //   UNETLoader(anima) + CLIPLoader(qwen_3_06b, 'stable_diffusion') + VAELoader(qwen_image_vae)
  //   EmptyLatentImage(Wan21 latent,16通道) + KSampler(euler/simple, 30步 CFG=4)
  // 关键：clip type 用 stable_diffusion，latent 用普通 EmptyLatentImage（不是 SD3）。
  anima: {
    label: 'Anima',
    unet: 'unet',
    clip: { loader: 'CLIPLoader', files: ['qwen_3_06b_base.safetensors'], type: 'stable_diffusion' },
    vae: 'qwen_image_vae.safetensors',
    latent: { node: 'EmptyLatentImage', step: 8 },
    sampling: null, // supported_models 里 shift=3 走默认
    steps: 30,
    cfg: 4,
    // 官方模板（image_anima_base_v1.json）采样器/调度器固定 er_sde + simple
    sampler: 'er_sde',
    scheduler: 'simple',
    negative: true,
    maxRefs: 0,
    note: '2B 轻量，二次元/插画向，8G 卡最舒服',
  },

  // ---------------------------------------------------------------- NewBie
  // 官方模板 image_newbieimage_exp0_1-t2i.json：
  //   UNETLoader(NewBie) + DualCLIPLoader(gemma_3_4b, jina_clip_v2, 'newbie') + VAELoader(ae)
  //   EmptySD3LatentImage + ModelSamplingAuraFlow(6) + KSampler(res_multistep/simple, 20步 CFG=5.5)
  newbie: {
    label: 'NewBie',
    unet: 'unet',
    clip: {
      loader: 'DualCLIPLoader',
      files: ['gemma_3_4b_it_bf16.safetensors', 'jina_clip_v2_bf16.safetensors'],
      type: 'newbie',
    },
    vae: 'z_image_ae.safetensors',
    latent: { node: 'EmptySD3LatentImage', step: 16 },
    sampling: { node: 'ModelSamplingAuraFlow', shift: 6 },
    steps: 20,
    cfg: 5.5,
    sampler: 'res_multistep',
    scheduler: 'simple',
    negative: true,
    maxRefs: 0,
    note: 'lumina2 血统，二次元新架构',
  },

  // ---------------------------------------------------------------- MOSS-Image
  // 官方模板 image_moss_image_t2i.json（ComfyUI 0.43 原生支持，不用装自定义节点）：
  //   UNETLoader(moss_image_sft_bf16) + CLIPLoader(qwen3.5_9b_bf16, 'moss_image')
  //   + VAELoader(flux2-vae) + EmptyFlux2LatentImage
  //   → SkipLayerGuidanceDiTSimple(single_layers="22") → KSampler(25 步, cfg=2.5, er_sde, simple)
  //
  // 三条容易写错的地方：
  //   · clip 的 type 必须是 'moss_image'（不是 flux2，虽然它用 flux2 的 VAE）；
  //   · **不要加 ModelSamplingSD3**。官方子图里根本没有这个节点，
  //     UNETLoader 直接接 SLG。官方模板明写：
  //     「Shift 要用 ModelSamplingAuraFlow 或 ModelSamplingFlux，
  //     **ModelSamplingSD3 用的是完全不同的尺度**」。
  //     加了它 sigma 尺度被改坏，出来就是一张彩色噪点（实测过）。
  //   · SLG 是 MOSS 专属的，接在 UNETLoader 之后、KSampler 之前；
  //     end_percent 用 0.5（官方子图取值）。
  //     关掉 SLG 会「非常真实但细节容易崩」（官方原话），所以默认开着。
  moss: {
    label: 'MOSS-Image',
    unet: 'unet',
    // clip.files 是**按量化优先的候选表**，不是写死一个：云端 Kaggle 那台只装了
    // int8_convrot 版（20GB 盘放不下 bf16），本地装的是 bf16。原来写死 bf16，
    // 对着云端提交直接 400 value_not_in_list —— 看着像「MOSS 用不了」，其实是文件名不对。
    // image-graph.addClip 会按主模型的量化档挑一个（见 pickClipFile）。
    clip: {
      loader: 'CLIPLoader',
      files: ['qwen3.5_9b_bf16.safetensors', 'qwen3.5_9b_int8_convrot.safetensors'],
      type: 'moss_image',
    },
    vae: 'flux2-vae.safetensors',
    latent: { node: 'EmptyFlux2LatentImage', step: 16 },
    // 注意：这里没有 sampling（不加 ModelSamplingSD3），
    // 跟官方子图一致：UNETLoader 直接接 SLG。
    // SLG：跳过部分层做引导，抑制画面崩坏。single_layers="22" 是官方给的档位。
    slg: { node: 'SkipLayerGuidanceDiTSimple', singleLayers: '22', startPercent: 0, endPercent: 0.5 },
    // 采样参数跟官方 ComfyUI 模板（25 步 / cfg 2.5 / er_sde / simple）：
    // 官方 OpenMOSS 原值是 50 步 / cfg 3 / euler，更慢但更接近训练结果。
    steps: 25,
    cfg: 2.5,
    sampler: 'er_sde',
    scheduler: 'simple',
    negative: true,
    // 参考图编辑（2026-11-10）：官方有一套 edit LoRA + TextEncodeMOSSImageEdit 节点。
    // 有参考图时 graph 会插 LoraLoaderModelOnly，并把条件改走
    // TextEncodeMOSSImageEdit（参考图进文本编码器 + VAE reference latents）。
    // 采样参数按官方 image_moss_image_edit 模板：30 步 / cfg 4 / euler / normal，
    // SLG 也比 t2i 放得宽（end 1.0 而不仅是 0.5）。
    editMode: 'mossEdit',
    // TextEncodeMOSSImageEdit 的 images 是 autogrow 输入，image_0… 能一直加；
    // 16 与 MiniMax H3 同一个口径（再多提示词里的 <Picture N> 就点名不过来了）。
    maxRefs: 16,
    editLora: 'moss_image_edit_lora_rank_64_bf16.safetensors',
    editFormat: 'Moss-Image-Edit',
    editSteps: 30,
    editCfg: 4,
    editSampler: 'euler',
    editScheduler: 'normal',
    editSlgEnd: 1,
    note: '画面里写中英文最准；配 edit LoRA 后参考图遵从度最高（连衣服都不让动），慢（t2i 约 100 秒、编辑约 160 秒）',
  },

  // ---------------------------------------------------------------- Krea 2
  // 2026-11-10 装：diffusion_models/krea2_turbo_fp8_scaled.safetensors（13.1GB）
  //   + text_encoders/qwen3vl_4b_fp8_scaled.safetensors（5.2GB）+ vae/qwen_image_vae.safetensors
  // 下面的连法不是抄文档来的，是本机实测出来的（D:/ComfyUI/_krea2_test_wf.json，
  // 1024x1024、8 步、cfg 1.0，出图正常）：
  //   UNETLoader → CLIPLoader(type='krea2') → VAELoader(qwen_image_vae)
  //   → 两个 CLIPTextEncode → EmptyLatentImage → KSampler(euler/simple)
  //
  // 三条容易写错的地方：
  //   · clip 的 type 必须是 'krea2'，不是 qwen_image、也不是 flux2。
  //     编码器是 Qwen3-VL-4B，但 CLIPLoader 的 type 决定用哪套投影，
  //     填错了不报错，出来是糊的。
  //   · latent 用普通 EmptyLatentImage 就行。KSampler 里会走
  //     fix_empty_latent_channels 把空 latent 的通道数补成模型要的
  //     （D:/ComfyUI/nodes.py 的 common_ksampler），所以不用 EmptySD3LatentImage。
  //   · cfg=1.0 是蒸馏版的规矩，负面提示词此时不参与计算，所以 negative:false
  //     （走 ConditioningZeroOut 占位，免得 CFG=1 时正负同路互相抵消成灰图）。
  krea: {
    label: 'Krea 2',
    unet: 'unet',
    clip: { loader: 'CLIPLoader', files: ['qwen3vl_4b_fp8_scaled.safetensors'], type: 'krea2' },
    vae: 'qwen_image_vae.safetensors',
    latent: { node: 'EmptyLatentImage', step: 16 },
    sampling: null,
    steps: 8,
    cfg: 1,
    sampler: 'euler',
    scheduler: 'simple',
    negative: false,
    // 参考图走 ReferenceLatent（跟 FLUX.2 同一条路），不动起始 latent。
    // 实测注意：Krea 2 的**提示词优先级高于参考图**。提示词里写了冲突的外貌
    // （比如参考图是男生、提示词写 long black hair + school uniform），
    // 它会直接换人；要保人就得让提示词写成「还是参考图里这个人」。
    editMode: 'referenceLatent',
    maxRefs: 4,
    note: '8 步出图，细节最锐的一档；参考图只看提示词，写「还是图里这个人」才保得住人',
  },
  // MiniMax H3 Image（2026-11-30，Comfy-Org 重打包版）。四件套：
  //   diffusion_models/minimax_h3_image_pruned_int8_convrot.safetensors（21GB）
  //   text_encoders/qwen3vl_32b_minimax_h3_int8_convrot.safetensors（25GB，CLIP type 必须填 minimax）
  //   vae/minimax_h3_image_vae_fp16.safetensors（1.17GB）
  // 与其它架构最大的区别：**没有 EmptyLatentImage**。
  // MiniMaxH3ImageConditioning 自己同时输出 positive（槽 0）和 LATENT（槽 1），
  // 尺寸由 width/height 输入决定（必须 32 的倍数），所以 latent.step 只用于对齐尺寸。
  // 采样固定 6 步 / cfg 1 / euler / simple / denoise 1；cfg=1 时负向不参与计算，
  // 所以 negative:false（走 ConditioningZeroOut 占位，避免正负同路互相抵消出灰图）。
  // 参考图最多 16 张，提示词里用 <Picture 1>…<Picture N> 点名；模型只读短边 2048。
  h3Image: {
    label: 'MiniMax H3 Image',
    unet: 'unet',
    clip: {
      loader: 'CLIPLoader',
      files: [
        'qwen3.8_27b_minimax_h3_image_pe_w4a8_gptq.safetensors',
        'qwen3vl_32b_minimax_h3_int8_convrot.safetensors',
        'qwen3vl_32b_minimax_h3_bf16.safetensors',
      ],
      type: 'minimax',
    },
    vae: 'minimax_h3_image_vae_fp16.safetensors',
    latent: { node: 'MiniMaxH3ImageConditioning', step: 32, fromConditioning: true },
    sampling: null,
    steps: 6,
    cfg: 1,
    sampler: 'euler',
    scheduler: 'simple',
    negative: false,
    editMode: 'h3Image',
    maxRefs: 16,
    note: '6 步出图，条件节点自产 latent；参考图最多 16 张用 <Picture N> 点名，cfg=1 时负向不生效（要排除什么写进正向）',
  },
}

/**
 * 文件名 → 架构键。
 *
 * 判定顺序很重要：先按完整文件名精确匹配（最可靠），
 * 再按关键字兜底（用户自己往目录里丢新文件时也能认出来）。
 */
const FILE_TO_ARCH = {
  // SDXL 家族（已装的老五位 + 新增两个）
  'NoobAI-XL-v1.1.safetensors': 'sdxl',
  'GuoFeng4_XL_2.5D.safetensors': 'sdxl',
  'animagine-xl-4.0-opt.safetensors': 'sdxl',
  'playground-v2.5-1024px-aesthetic-fp16.safetensors': 'sdxl',
  'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors': 'sdxl',
  'ponyDiffusionV6XL_v6.safetensors': 'sdxl',

  // SD3.5
  'sd3.5_medium_incl_clips_t5xxlfp8scaled.safetensors': 'sd35',

  // 新架构（都在 diffusion_models/ 下，不是 checkpoints/）
  'flux-2-klein-4b.safetensors': 'flux2',
  'flux1-dev-kontext_fp8_scaled.safetensors': 'flux1kontext',
  'Qwen_Image-Q4_K_M.gguf': 'qwen',
  'qwen-image-edit-2511-Q4_K_M.gguf': 'qwenEdit',
  'z_image_turbo_int8_convrot.safetensors': 'zimage',
  // Z-Image-Turbo GGUF（2026-11-10 装，gguf-org/z-image-gguf）
  'z-image-turbo-q4_k_m.gguf': 'zimageGguf',
  'anima-aesthetic-v1.1.safetensors': 'anima',
  'NewBie-Image-Exp0.1-bf16.safetensors': 'newbie',

  // MOSS-Image（Comfy-Org 重打包版）
  'moss_image_sft_bf16.safetensors': 'moss',
  'moss_image_base_bf16.safetensors': 'moss',
  'moss_image_sft_int8_convrot.safetensors': 'moss',
  'moss_image_base_int8_convrot.safetensors': 'moss',

  // Krea 2（2026-11-10）。turbo 是 8 步蒸馏版，raw 是全量版（本机没装，
  // 先占个名，将来下了 Turbo/raw 都能认）。
  'krea2_turbo_fp8_scaled.safetensors': 'krea',
  'krea2_raw_fp8_scaled.safetensors': 'krea',
  // MiniMax H3 Image（2026-11-30，AMD 通道 + 本地都用这一套）
  'minimax_h3_image_pruned_int8_convrot.safetensors': 'h3Image',
  'minimax_h3_image_pruned_w4a8.safetensors': 'h3Image',
  'minimax_h3_image_bf16.safetensors': 'h3Image',
}

/** 关键字兜底：用户自己丢进目录的文件也能认。顺序 = 优先级。 */
const PATTERN_TO_ARCH = [
  // MiniMax H3 Image 放最前：比 moss 更具体，且文件名自带 minimax_h3_image。
  [/minimax[-_.]?h3.*image/i, 'h3Image'],
  // Krea 2 次之：krea2_* 不含其它关键词，用最具体的兜住。
  [/krea[-_.]?2/i, 'krea'],
  [/moss[-_.]?image|moss_image/i, 'moss'],
  [/flux1.*kontext|kontext/i, 'flux1kontext'],
  [/flux[-_.]?2/i, 'flux2'],
  [/qwen.*edit/i, 'qwenEdit'],
  [/qwen.?image/i, 'qwen'],
  // z-image 的 .gguf 走 zimageGguf，必须排在通用 zimage 兜底前面
  [/z[-_]?image.*\.gguf/i, 'zimageGguf'],
  [/z[-_]?image/i, 'zimage'],
  [/anima/i, 'anima'],
  [/newbie/i, 'newbie'],
  [/sd3\.?5|sd3_5/i, 'sd35'],
  [/xl|sdxl|pony|illustrious|noob|animagine|guofeng|juggernaut|playground/i, 'sdxl'],
]

/** 从文件名推断架构；认不出来返回 null（调用方要如实报错，别猜）。 */
export function archOfFile(file) {
  const name = String(file || '').split('/').pop()
  if (FILE_TO_ARCH[name]) return FILE_TO_ARCH[name]
  for (const [re, arch] of PATTERN_TO_ARCH) {
    if (re.test(name)) return arch
  }
  return null
}

/** 拿架构定义；拿不到就抛错，别默默按 SDXL 跑出鬼图。 */
export function archDef(arch) {
  const a = ARCHITECTURES[arch]
  if (!a) throw new Error(`不认识的模型架构：${arch}`)
  return a
}

/**
 * 这个架构支持哪些能力。界面按它给模型打标签、禁用不支持的操作。
 *   t2i     纯文字出图（所有架构）
 *   edit    参考编辑（模型理解主体，能转视角/换装）
 *
 * 2026-11-09：i2i / cn 两个标签已撤。SDXL 在这套工作流里只当「初始图模型」，
 * 界面不再暴露图生图 / ControlNet；后端那一套能力保留，别的代码要用还能调。
 */
export function archCapabilities(arch) {
  const a = archDef(arch)
  // ① 纯文字出图：所有架构都有。包括 Qwen-Image-Edit 和 FLUX.2 ——
  //    实测 TextEncodeQwenImageEditPlus 的 image1 是 optional，不传图照样编码；
  //    FLUX.2 更是同一个主模型既可 t2i 也可编辑（官方有两份模板）。
  const caps = ['t2i']

  // ② 图生图（i2i）不再打标签：SDXL 只当初始图模型，界面不暴露这个操作。
  //    后端 VAEEncode + denoise 那段代码还留着，别把它当成能用的功能推荐给用户。

  // ③ 参考编辑：模型「看懂主体」再按指令改（转视角/换装保脸）。
  //    两种实现方式（initLatent / referenceLatent）在 image-graph.js 里分开连，
  //    对调用方是同一件事，所以能力标签统一叫 edit。
  //    FLUX.2 / Qwen-Edit 靠这个能力从一张全身图推三视图，别撤。
  if (a.editMode) caps.push('edit')

  return caps
}

/** 这个架构是否走 SamplerCustomAdvanced（FLUX.2 专用）。 */
export function usesCustomSampler(arch) {
  return Boolean(archDef(arch).customAdvanced)
}

/**
 * 单文件 checkpoint 的参数模板（2026-12-23，社区常用起点）。
 *
 * 以前 SDXL 全家共用配置里的 28 步 / CFG 5 / euler_ancestral，
 * 但写实（Juggernaut 要 DPM++ 2M Karras、CFG 4-6）、Pony（CFG 7 + score_9 触发词）、
 * 动漫系（clip skip 2）各自的最优起点完全不同。表里只写「和默认不一样」的项，
 * 显式传入的 steps/cfg/sampler 仍然优先（手动调参不被覆盖）。
 */
export const CHECKPOINT_TUNING = {
  'Juggernaut-XL_v9_RunDiffusionPhoto_v2.safetensors': { steps: 30, cfg: 5, sampler: 'dpmpp_2m', scheduler: 'karras' },
  'GuoFeng4_XL_2.5D.safetensors': { steps: 28, cfg: 6, sampler: 'euler_ancestral', scheduler: 'normal', clipSkip: 2 },
  'NoobAI-XL-v1.1.safetensors': { steps: 28, cfg: 6, sampler: 'euler_ancestral', scheduler: 'normal', clipSkip: 2 },
  'animagine-xl-4.0-opt.safetensors': { steps: 28, cfg: 6, sampler: 'euler_ancestral', scheduler: 'normal', clipSkip: 2 },
  'ponyDiffusionV6XL_v6.safetensors': { steps: 25, cfg: 7, sampler: 'euler_ancestral', scheduler: 'normal', clipSkip: 2 },
  'playground-v2.5-1024px-aesthetic-fp16.safetensors': { steps: 28, cfg: 3, sampler: 'euler_ancestral', scheduler: 'normal', clipSkip: 2 },
}

/** 按模型文件名取 checkpoint 模板；没有就返回 null。 */
export function checkpointTuning(file) {
  const name = String(file || '').split(/[\\/]/).pop()
  return CHECKPOINT_TUNING[name] || null
}
