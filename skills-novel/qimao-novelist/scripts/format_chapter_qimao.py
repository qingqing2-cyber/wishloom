#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
七猫章节文件分隔符处理脚本
只保留首尾两个"---"分隔符，中间所有分隔符去掉，统一章节格式。
"""

import os
import re
import sys

# 处理 Windows 控制台编码问题
if sys.platform == 'win32':
    import io
    if hasattr(sys.stdout, 'buffer'):
        sys.stdout = io.TextIOWrapper(sys.stdout.buffer, encoding='utf-8', errors='replace')
    if hasattr(sys.stderr, 'buffer'):
        sys.stderr = io.TextIOWrapper(sys.stderr.buffer, encoding='utf-8', errors='replace')


def process_chapter_file(file_path, output_path=None):
    """处理章节文件，只保留首尾两个"---"分隔符。"""
    with open(file_path, 'r', encoding='utf-8') as f:
        content = f.read()

    lines = content.split('\n')
    separator_indices = []
    for i, line in enumerate(lines):
        if line.strip() == '---':
            separator_indices.append(i)

    if len(separator_indices) < 2:
        print(f"文件 {file_path} 分隔符数量不足2个，无需处理")
        return

    first_sep = separator_indices[0]
    last_sep = separator_indices[-1]
    indices_to_remove = separator_indices[1:-1]

    new_lines = [line for i, line in enumerate(lines) if i not in indices_to_remove]
    new_content = '\n'.join(new_lines)

    if output_path is None:
        output_path = file_path

    with open(output_path, 'w', encoding='utf-8') as f:
        f.write(new_content)

    print(f"处理完成: {file_path}")
    print(f"  - 原分隔符数量: {len(separator_indices)}")
    print(f"  - 删除分隔符数量: {len(indices_to_remove)}")
    print(f"  - 保留分隔符位置: 第{first_sep + 1}行、第{last_sep + 1}行")


def process_directory(directory):
    """处理目录下所有章节文件。"""
    pattern = re.compile(r'^第\d+章.*\.md$')
    files_processed = 0
    for filename in os.listdir(directory):
        if pattern.match(filename):
            process_chapter_file(os.path.join(directory, filename))
            files_processed += 1
    print(f"\n共处理 {files_processed} 个章节文件")


def main():
    if len(sys.argv) < 2:
        print("用法:")
        print("  python format_chapter_qimao.py <文件路径>           # 处理单个文件")
        print("  python format_chapter_qimao.py <目录路径>           # 处理目录下所有章节文件")
        print("  python format_chapter_qimao.py <文件路径> <输出路径> # 处理单个文件并输出到指定路径")
        sys.exit(1)

    input_path = sys.argv[1]
    if len(sys.argv) >= 3:
        process_chapter_file(input_path, sys.argv[2])
    elif os.path.isdir(input_path):
        process_directory(input_path)
    elif os.path.isfile(input_path):
        process_chapter_file(input_path)
    else:
        print(f"路径不存在: {input_path}")
        sys.exit(1)


if __name__ == '__main__':
    main()
