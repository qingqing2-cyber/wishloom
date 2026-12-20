#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
七猫小说项目初始化脚本（跨平台）

为一部新小说创建工作区：创建 novels/[书名]/ 目录、初始化 .learnings/ 记忆文件骨架。
用法:
  python init_novel_qimao.py <小说名称> [--clean]
"""

import os
import sys
import shutil

# 处理 Windows 控制台编码问题
if sys.platform == 'win32':
    import io
    if hasattr(sys.stdout, 'buffer'):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'buffer'):
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')


def script_dir():
    return os.path.dirname(os.path.abspath(__file__))


def main():
    args = sys.argv[1:]
    if not args or args[0] in ('-h', '--help'):
        print("用法: python init_novel_qimao.py <小说名称> [--clean]")
        print("  为一部新小说初始化工作区（novels/[书名]/ + .learnings/）。")
        print("  --clean  清除旧的输出文件与记忆文件，重新开始。")
        sys.exit(0)

    clean = '--clean' in args
    novel_name = next((a for a in args if not a.startswith('-')), None)
    if not novel_name:
        print("错误: 请提供小说名称")
        sys.exit(1)

    skill_dir = os.path.dirname(script_dir())          # qimao-novelist/
    project_dir = os.path.join(skill_dir, 'novels', novel_name)
    learnings_src = os.path.join(skill_dir, 'learnings-templates')
    learnings_dst = os.path.join(project_dir, '.learnings')

    print("=" * 50)
    print("  七猫小说生成器 - 初始化工作区")
    print("=" * 50)
    print(f"  小说名称: 《{novel_name}》")
    print(f"  清除旧数据: {'是' if clean else '否'}")

    if clean and os.path.isdir(project_dir):
        print("\n[步骤] 清除旧的工作区...")
        shutil.rmtree(project_dir)

    os.makedirs(project_dir, exist_ok=True)

    # 初始化记忆文件
    os.makedirs(learnings_dst, exist_ok=True)
    if os.path.isdir(learnings_src):
        for fname in os.listdir(learnings_src):
            src = os.path.join(learnings_src, fname)
            if os.path.isfile(src):
                shutil.copy2(src, os.path.join(learnings_dst, fname))
        print(f"[步骤] 已写入记忆文件到 {learnings_dst}")
    else:
        print(f"[警告] 未找到模板目录 {learnings_src}，请手动创建 .learnings/")

    # 占位说明文件
    readme = os.path.join(project_dir, 'README.md')
    if not os.path.exists(readme):
        with open(readme, 'w', encoding='utf-8') as f:
            f.write(f"# 《{novel_name}》\n\n七猫小说工作区。\n\n"
                    f"- 大纲：00-大纲.md\n"
                    f"- 人物档案：01-人物档案.md\n"
                    f"- 情绪曲线：02-情绪曲线.md\n"
                    f"- 黄金开篇：03-黄金开篇.md\n"
                    f"- 章节文件：第XX章_章名.md\n"
                    f"- 连续性记忆：.learnings/\n"
                    f"- 图解：图解/\n")

    print(f"\n[信息] 《{novel_name}》工作区初始化完成！")
    print(f"  工作区: {project_dir}")
    print(f"  下一步:")
    print(f"    1. 向 AI 描述小说方向/题材（书名、情绪标签、题材、主角、反差、冲突、章节数）")
    print(f"    2. AI 生成大纲到 00-大纲.md，卷级规划到 卷X-章节规划.md")
    print(f"    3. 逐章生成，每章保存为 第XX章_章名.md")
    print(f"    4. 每章写后运行 scripts/auto_backfill_qimao.py 回填大纲")


if __name__ == '__main__':
    main()
