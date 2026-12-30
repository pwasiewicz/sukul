import { useState } from "react";
import type { ContextMenuState, MenuItem } from "./treeMenu";
import { ChevronRightIcon } from "../../ui/Icons";

interface TreeContextMenuProps {
  menu: ContextMenuState;
  items: MenuItem[];
  onAction: (action: string) => (e: React.MouseEvent) => void;
}

/** Menu PPM drzewa z podmenu (Script as). */
export function TreeContextMenu({ menu, items, onAction }: TreeContextMenuProps) {
  const [openSubmenu, setOpenSubmenu] = useState<string | null>(null);
  if (items.length === 0) return null;

  return (
    <div
      className="popover fixed z-50 min-w-[210px]"
      style={{ left: menu.x, top: menu.y }}
    >
      {items.map((item) => (
        <div
          key={item.action}
          className="relative"
          onMouseEnter={() => setOpenSubmenu(item.children ? item.action : null)}
        >
          {item.separator && <div className="menu-separator" />}
          {item.children ? (
            <>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  setOpenSubmenu((cur) => (cur === item.action ? null : item.action));
                }}
                className="menu-item"
                data-open={openSubmenu === item.action || undefined}
              >
                {item.label}
                <ChevronRightIcon size={12} className="opacity-70" />
              </button>
              {openSubmenu === item.action && (
                <div
                  className={`popover absolute top-0 -mt-1 min-w-[170px] ${
                    menu.x + 420 > window.innerWidth ? "right-full mr-1" : "left-full ml-1"
                  }`}
                >
                  {item.children.map((child) => (
                    <div key={child.action}>
                      {child.separator && <div className="menu-separator" />}
                      <button onClick={onAction(child.action)} className="menu-item">
                        {child.label}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </>
          ) : (
            <button onClick={onAction(item.action)} className="menu-item">
              {item.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
