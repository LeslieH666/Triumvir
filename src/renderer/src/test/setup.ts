import { afterEach } from 'vitest';
import { cleanup } from '@testing-library/react';

// 每个用例后卸载渲染的组件，避免互相影响
afterEach(() => cleanup());
