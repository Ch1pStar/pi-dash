import resolve from '@rollup/plugin-node-resolve';
import commonjs from '@rollup/plugin-commonjs';
import typescript from '@rollup/plugin-typescript';
import terser from '@rollup/plugin-terser';
import html from '@rollup/plugin-html';
import css from 'rollup-plugin-css-only'
import copy from 'rollup-plugin-copy';

const isProd = process.env.BUILD === 'production';

export default {
  input: 'src/index.ts',
  output: {
    dir: 'dist',
    format: 'esm',
    sourcemap: !isProd,
  },
  plugins: [
    resolve(),
    commonjs(),
    typescript({ sourceMap: !isProd }),
    html({
      fileName: 'index.html',
      title: 'DigiFiz Dash',
    }),
    copy({
      targets: [
        { src: 'src/assets/fonts/*.ttf', dest: 'dist/assets/fonts' },
        { src: 'src/assets/images/*.png', dest: 'dist/assets/images' },
      ],
      verbose: true,
    }),
    css({
      output: 'bundle.css',
    }),
    isProd && terser(),
  ],
  watch: {
    clearScreen: false,
    include: 'src/**',
  },
};