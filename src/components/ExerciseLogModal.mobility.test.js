import React from 'react';
import { render, screen } from '@testing-library/react';
import ExerciseLogModal from './ExerciseLogModal';
import catalog from '../data/hipMobility.json';

jest.mock('./SetTimer', () => () => <div>Timer</div>);
jest.mock('./RecordBadges', () => () => null);
jest.mock('./VolumeGraph', () => () => null);
jest.mock('./CoachFeedback', () => () => null);
jest.mock('./RestAdvisor', () => () => null);
jest.mock('../utils/buildInfo', () => ({ formatBuildId: () => 'test' }));
jest.mock('../context/AuthContext', () => ({ useAuth: () => ({ user: null }) }));
jest.mock('../context/CoachContext', () => ({ useCoach: () => ({ isOnboarded: false, coachActive: false, profile: {}, metadata: {} }) }));

beforeEach(() => {
  localStorage.clear();
  HTMLElement.prototype.scrollTo = jest.fn();
});

function show(exercise) {
  return render(<ExerciseLogModal exercise={exercise} logs={{}} onClose={jest.fn()} onSaved={jest.fn()} />);
}

test('mobility video appears after title and before build badge, with clear hold instructions', () => {
  const drill = catalog.find((item) => item.id === 'mob-hip-flexor-stretch');
  show(drill);
  const link = screen.getByRole('link', { name: `Watch ${drill.name} on YouTube (opens in a new tab)` });
  expect(link).toHaveAttribute('href', drill.videoUrl);
  expect(link).toHaveAttribute('target', '_blank');
  expect(link).toHaveAttribute('rel', 'noopener noreferrer');
  expect(link.previousElementSibling).toBe(screen.getByRole('heading', { name: drill.name }));
  expect(link.nextElementSibling).toHaveClass('build-id-tag');
  expect(screen.getByText(drill.dose)).toBeInTheDocument();
  expect(screen.getByText(drill.logging)).toBeInTheDocument();
});

test('strength exercise and unknown mobility IDs never show video or mobility dose', () => {
  const drill = catalog[0];
  const view = show({ ...drill, type: 'Strength' });
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
  expect(screen.queryByText(drill.dose)).not.toBeInTheDocument();
  view.rerender(<ExerciseLogModal exercise={{ ...drill, id: 'unknown' }} logs={{}} onClose={jest.fn()} onSaved={jest.fn()} />);
  expect(screen.queryByRole('link')).not.toBeInTheDocument();
});
