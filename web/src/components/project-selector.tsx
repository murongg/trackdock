import {
  Building2,
  Check,
  ChevronsUpDown,
  LayoutGrid,
  Plus,
} from 'lucide-react';
import { DropdownSearch, useDropdownSearch } from '@/components/dropdown-search';
import { filterDropdown } from '@/lib/dropdown-search';
import { ProjectTypeIcon } from '@/components/analytics-icons';
import { useAnimatedSidebarPanel } from '@/components/motion/animated-sidebar/context';
import { Button } from '@/components/motion/button/base';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@/components/motion/dropdown-menu';
import type { OrgMembershipDto, ProjectDto } from '@/lib/api';
import { useT } from '@/lib/app-i18n';
import { cn } from '@/lib/utils';

interface ProjectSelectorProps {
  orgs: OrgMembershipDto[];
  activeOrg: OrgMembershipDto | null;
  projects: ProjectDto[];
  activeProjectId?: string;
  canManageOrg: boolean;
  onSelectProject: (projectSlug: string) => void;
  onViewAllProjects: () => void;
  onSelectOrg: (orgSlug: string) => void;
  onCreateProject: () => void;
  onCreateOrg: () => void;
}

/**
 * 1:1 OpenPanel-style unified Organization & Project Switcher built on official beUI `<DropdownMenu>`.
 * Replaces stacked double selects with one crisp combobox that includes instant "+ Create new project"
 * and "+ New organization" actions right inside the switcher menu.
 */
export function ProjectSelector({
  orgs,
  activeOrg,
  projects,
  activeProjectId,
  canManageOrg,
  onSelectProject,
  onViewAllProjects,
  onSelectOrg,
  onCreateProject,
  onCreateOrg,
}: ProjectSelectorProps) {
  const t = useT();
  const { collapsed } = useAnimatedSidebarPanel();
  const activeProject = activeProjectId
    ? projects.find((p) => p.id === activeProjectId)
    : undefined;

  const { searchable, query, setQuery } = useDropdownSearch(projects.length + orgs.length);
  const visibleProjects = filterDropdown(projects, query, (p) => [p.name, p.slug]);
  const visibleOrgs = filterDropdown(orgs, query, ({ org }) => [org.name, org.slug]);
  const filtering = Boolean(query.trim());
  const triggerLabel = activeProject?.name ?? activeOrg?.org.name ?? t('nav.selectProject');

  return (
    <DropdownMenu onOpenChange={() => setQuery('')}>
      <DropdownMenuTrigger>
        <Button
          size={collapsed ? 'icon' : 'sm'}
          variant="outline"
          aria-label={collapsed ? triggerLabel : undefined}
          title={collapsed ? triggerLabel : undefined}
          className={cn(
            'rounded-md font-medium',
            !collapsed && 'min-w-0 flex-1 justify-start gap-2 px-2.5',
          )}
        >
          {activeProject ? (
            <ProjectTypeIcon
              type={activeProject.project_type}
              className="size-3.5 shrink-0 text-muted-foreground"
            />
          ) : (
            <Building2 className="size-3.5 shrink-0 text-muted-foreground" />
          )}
          {!collapsed && (
            <>
              <span className="truncate">{triggerLabel}</span>
              <ChevronsUpDown className="ml-auto size-3.5 shrink-0 opacity-50" />
            </>
          )}
        </Button>
      </DropdownMenuTrigger>

      <DropdownMenuContent align="start" className="w-60">
        {searchable && (
          <DropdownSearch
            value={query}
            onChange={setQuery}
            empty={!visibleProjects.length && !visibleOrgs.length}
          />
        )}
        {(!filtering || visibleProjects.length > 0) && (
          <DropdownMenuLabel>{t('nav.projects')}</DropdownMenuLabel>
        )}
        {visibleProjects.map((project) => (
          <DropdownMenuItem
            key={project.id}
            textValue={project.name}
            onSelect={() => onSelectProject(project.slug)}
          >
            <ProjectTypeIcon
              type={project.project_type}
              className="size-3.5 shrink-0 text-muted-foreground"
            />
            <span className="truncate">{project.name}</span>
            {project.id === activeProjectId && (
              <DropdownMenuShortcut>
                <Check className="size-3.5 text-foreground" />
              </DropdownMenuShortcut>
            )}
          </DropdownMenuItem>
        ))}

        {!filtering && (
          <>
            <DropdownMenuItem onSelect={onViewAllProjects}>
              <LayoutGrid className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t('nav.allProjects')}</span>
            </DropdownMenuItem>

            {canManageOrg && (
              <DropdownMenuItem
                className="text-blue-500"
                onSelect={onCreateProject}
              >
                <Plus className="size-3.5 shrink-0" />
                <span>{t('nav.createNewProject')}</span>
              </DropdownMenuItem>
            )}
          </>
        )}

        {(!filtering || visibleOrgs.length > 0) && (
          <>
            {(!filtering || visibleProjects.length > 0) && <DropdownMenuSeparator />}
            <DropdownMenuLabel>{t('nav.organizations')}</DropdownMenuLabel>
          </>
        )}
        {visibleOrgs.map((membership) => (
          <DropdownMenuItem
            key={membership.org.id}
            textValue={membership.org.name}
            onSelect={() => onSelectOrg(membership.org.slug)}
          >
            <Building2 className="size-3.5 shrink-0 text-muted-foreground" />
            <span className="truncate">{membership.org.name}</span>
            {membership.org.id === activeOrg?.org.id && (
              <DropdownMenuShortcut>
                <Check className="size-3.5 text-foreground" />
              </DropdownMenuShortcut>
            )}
          </DropdownMenuItem>
        ))}

        {!filtering && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={onCreateOrg}>
              <Plus className="size-3.5 shrink-0 text-muted-foreground" />
              <span>{t('nav.newOrganization')}</span>
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
