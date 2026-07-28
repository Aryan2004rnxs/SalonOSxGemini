DO $$ 
BEGIN
    -- Drop existing policies if they exist so we can recreate them cleanly
    DROP POLICY IF EXISTS "Allow public read for active branches" ON public.branches;
    DROP POLICY IF EXISTS "Allow public read for organizations" ON public.organizations;
    DROP POLICY IF EXISTS "Allow public read for active catalog items" ON public.catalog_items;
    
    -- Recreate them
    CREATE POLICY "Allow public read for active branches" 
    ON public.branches FOR SELECT 
    USING (is_active IS NOT FALSE);

    CREATE POLICY "Allow public read for organizations" 
    ON public.organizations FOR SELECT 
    USING (true);

    CREATE POLICY "Allow public read for active catalog items" 
    ON public.catalog_items FOR SELECT 
    USING (is_active = true AND type = 'SERVICE');
END $$;
