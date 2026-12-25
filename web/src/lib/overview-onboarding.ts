export interface ProjectOnboardingCheckInput {
  clientId: string;
  totalEvents: number | null | undefined;
  filterCount: number;
  botFilter: string;
}

export interface ProjectOnboardingVisibilityInput extends ProjectOnboardingCheckInput {
  loading: boolean;
  /**
   * Project-wide event existence across all time (`undefined` while loading or not queried).
   * Onboarding must remain hidden unless this is explicitly `false` so short empty ranges
   * (e.g. last 30 minutes) never flash or re-open the first-event setup card.
   */
  projectHasEvents: boolean | undefined;
}

export function needsProjectEventsCheck({
  clientId,
  totalEvents,
  filterCount,
  botFilter,
}: ProjectOnboardingCheckInput): boolean {
  return (
    Boolean(clientId) &&
    totalEvents === 0 &&
    filterCount === 0 &&
    botFilter !== 'only'
  );
}

export function shouldShowProjectOnboarding(
  input: ProjectOnboardingVisibilityInput,
): boolean {
  return (
    !input.loading &&
    needsProjectEventsCheck(input) &&
    input.projectHasEvents === false
  );
}
