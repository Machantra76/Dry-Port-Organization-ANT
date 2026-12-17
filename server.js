const express = require('express');
const { Pool } = require('pg');
const path = require('path');
const cors = require('cors');
const multer = require('multer'); // 🌟 បន្ថែម Multer សម្រាប់ការ Upload ឯកសារ PDF ជា Memory Buffer
const fs = require('fs');
const axios = require('axios');

const app = express();
const PORT = process.env.PORT || 3000;
app.use(express.static(__dirname));

// 🌟 ប្រើ memoryStorage ដើម្បីទាញយក Buffer របស់ PDF យកមកបម្លែងជា Base64 រក្សាទុកក្នុង Database
const upload = multer({ 
    storage: multer.memoryStorage(),
    limits: { fileSize: 10 * 1024 * 1024 }, // កំណត់ទំហំអតិបរមា 10MB
    fileFilter: (req, file, cb) => {
        if (file.mimetype === 'application/pdf') {
            cb(null, true);
        } else {
            cb(new Error('សូមអនុញ្ញាតតែឯកសារប្រភេទ PDF ប៉ុណ្ណោះ!'), false);
        }
    }
});

// ការតភ្ជាប់ PostgreSQL Database
const pool = new Pool({
    connectionString: process.env.DATABASE_URL || 'postgresql://user:password@localhost:5432/hr_db',
    ssl: process.env.DATABASE_URL ? { rejectUnauthorized: false } : false
});

app.use(cors());
// 🌟 កំណត់ Limit 50mb ដើម្បីការពារ Error 413 (Payload Too Large) ពេលបញ្ជូនទិន្នន័យធំៗ
app.use(express.json({ limit: '50mb' }));
app.use(express.urlencoded({ limit: '50mb', extended: true }));

app.use(express.static(path.join(__dirname, 'public')));
app.use('/views', express.static(path.join(__dirname, 'views')));

function normalizeEntityCode(entityInput, invoiceNo = '') {
    const raw = String(entityInput || '').trim().toUpperCase();
    if (raw === 'ANT1') return 'ANT1';
    if (raw === 'ANT') return 'ANT';
    const invNo = String(invoiceNo || '').trim().toUpperCase();
    if (invNo.startsWith('ANT1-') || invNo.startsWith('ANT1/')) return 'ANT1';
    return 'ANT';
}

async function processPendingSchedules() {
    try {
        const result = await pool.query(
            `SELECT * FROM scheduled_messages WHERE status = 'Pending' AND schedule_time <= NOW()`
        );

        const pendingTasks = result.rows;
        if (pendingTasks.length === 0) return { count: 0, success: 0 };

        let successCount = 0;
        for (const item of pendingTasks) {
            try {
                await pool.query("UPDATE scheduled_messages SET status = 'Sent' WHERE id = $1", [item.id]);
                successCount++;
            } catch (err) {
                console.error(`❌ [Schedule Error ID ${item.id}]:`, err.message);
                await pool.query("UPDATE scheduled_messages SET status = $1 WHERE id = $2", [`Failed: ${err.message}`, item.id]);
            }
        }
        return { count: pendingTasks.length, success: successCount };
    } catch (err) {
        console.error('❌ [processPendingSchedules Error]:', err.message);
        return { count: 0, success: 0, error: err.message };
    }
}
app.get('/api/run-cron', async (req, res) => {
    try {
        const nowUTC = new Date();
        const localTimeStr = nowUTC.toLocaleString('en-GB', { timeZone: 'Asia/Phnom_Penh' });
        
        console.log(`⏰ [Cron Triggered] Server UTC Time: ${nowUTC.toISOString()}`);
        console.log(`🇰🇭 [Cron Triggered] Local (Phnom Penh) Time: ${localTimeStr}`);

        const result = await processPendingSchedules();
        
        res.json({ 
            success: true, 
            processedCount: result ? result.count : 0,
            successCount: result ? result.success : 0
        });
    } catch (err) {
        res.status(500).json({ success: false, error: err.message });
    }
});


// មុខងារសម្រាប់បង្កើត Tables ក្នុង Database ដោយស្វ័យប្រវត្តពេល Start Server
async function initializeDatabase() {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // ១. តារាងបុគ្គលិក (Employees)
        await client.query(`
            CREATE TABLE IF NOT EXISTS employees (
                id SERIAL PRIMARY KEY,
                employee_code VARCHAR(50) UNIQUE NOT NULL,
                full_name VARCHAR(150) NOT NULL,
                department VARCHAR(100) NOT NULL,
                position VARCHAR(100) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២. តារាងកត់ត្រាវត្តមាន (Attendance Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS attendance_logs (
                id SERIAL PRIMARY KEY,
                employee_code VARCHAR(50) NOT NULL,
                work_date DATE NOT NULL,
                check_in_time TIMESTAMP,
                check_out_time TIMESTAMP,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៣. តារាងទ្រព្យសម្បត្តិ និងស្តុក (Inventory & Assets)
        await client.query(`
            CREATE TABLE IF NOT EXISTS inventory_items (
                id SERIAL PRIMARY KEY,
                item_code VARCHAR(50) UNIQUE NOT NULL,
                item_name VARCHAR(150) NOT NULL,
                category VARCHAR(100) NOT NULL,
                quantity INT NOT NULL DEFAULT 0,
                unit VARCHAR(50) NOT NULL,
                status VARCHAR(50) DEFAULT 'Available',
                holder_or_location VARCHAR(150),
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៤. តារាងដំណើរការប្រាក់បៀវត្សរ៍ (Payroll Records)
        await client.query(`
            CREATE TABLE IF NOT EXISTS payroll_records (
                id SERIAL PRIMARY KEY,
                branch VARCHAR(50) NOT NULL DEFAULT 'ANT DRY PORT',
                employee_code VARCHAR(50) NOT NULL,
                full_name VARCHAR(150) NOT NULL,
                base_salary NUMERIC(10, 2) NOT NULL DEFAULT 0,
                allowance NUMERIC(10, 2) NOT NULL DEFAULT 0,
                ot_amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
                deduction NUMERIC(10, 2) NOT NULL DEFAULT 0,
                previous_debt NUMERIC(10, 2) NOT NULL DEFAULT 0,
                new_debt NUMERIC(10, 2) NOT NULL DEFAULT 0,
                net_salary NUMERIC(10, 2) NOT NULL DEFAULT 0,
                pay_month VARCHAR(50) NOT NULL,
                present_days INT DEFAULT 26,
                absent_days INT DEFAULT 0,
                note TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        await client.query(`ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS ot_amount NUMERIC(10, 2) NOT NULL DEFAULT 0;`);
        await client.query(`ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS present_days INT DEFAULT 26;`);
        await client.query(`ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS absent_days INT DEFAULT 0;`);
        await client.query(`ALTER TABLE payroll_records ADD COLUMN IF NOT EXISTS note TEXT;`);

        // ៥. តារាងគណនេយ្យប្រាក់ចំណូល (Revenues)
        await client.query(`
            CREATE TABLE IF NOT EXISTS revenues (
                id SERIAL PRIMARY KEY,
                revenue_date DATE NOT NULL,
                category VARCHAR(150) NOT NULL,
                description TEXT,
                amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
                received_by VARCHAR(100) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៦. តារាងគណនេយ្យទទួល (Accounts Receivable)
        await client.query(`
            CREATE TABLE IF NOT EXISTS accounts_receivable (
                id SERIAL PRIMARY KEY,
                customer_name VARCHAR(150) NOT NULL,
                invoice_date DATE NOT NULL,
                due_date DATE NOT NULL,
                amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
                status VARCHAR(50) DEFAULT 'Pending',
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៧. តារាងចំណាយ (Expenses)
        await client.query(`
            CREATE TABLE IF NOT EXISTS expenses (
                id SERIAL PRIMARY KEY,
                expense_date DATE NOT NULL,
                category VARCHAR(150) NOT NULL,
                description TEXT,
                amount NUMERIC(10, 2) NOT NULL DEFAULT 0,
                paid_to VARCHAR(150) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៨. តារាងគ្រប់គ្រងរថយន្ត (Fleet Vehicles)
        await client.query(`
            CREATE TABLE IF NOT EXISTS fleet_vehicles (
                id SERIAL PRIMARY KEY,
                vehicle_code VARCHAR(50) UNIQUE NOT NULL,
                model VARCHAR(150) NOT NULL,
                plate_number VARCHAR(50) UNIQUE NOT NULL,
                capacity VARCHAR(100),
                status VARCHAR(50) DEFAULT 'Available',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៩. តារាងគ្រប់គ្រងអ្នកបើកបរ (Drivers)
        await client.query(`
            CREATE TABLE IF NOT EXISTS drivers (
                id SERIAL PRIMARY KEY,
                driver_code VARCHAR(50) UNIQUE NOT NULL,
                full_name VARCHAR(150) NOT NULL,
                phone VARCHAR(50) NOT NULL,
                license_number VARCHAR(100) UNIQUE NOT NULL,
                status VARCHAR(50) DEFAULT 'Available',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១០. តារាងការចាត់ចែងការដឹកជញ្ជូន (Transport Dispatches)
        await client.query(`
            CREATE TABLE IF NOT EXISTS transport_dispatches (
                id SERIAL PRIMARY KEY,
                dispatch_code VARCHAR(50) UNIQUE NOT NULL,
                vehicle_code VARCHAR(50) NOT NULL,
                driver_name VARCHAR(150) NOT NULL,
                destination TEXT NOT NULL,
                dispatch_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Dispatched',
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១១. តារាងគ្រប់គ្រងប្រេងឥន្ធនៈ (Fuel Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS fuel_logs (
                id SERIAL PRIMARY KEY,
                vehicle_code VARCHAR(50) NOT NULL,
                log_date DATE NOT NULL,
                liters NUMERIC(10, 2) NOT NULL DEFAULT 0,
                cost_per_liter NUMERIC(10, 2) NOT NULL DEFAULT 0,
                total_cost NUMERIC(10, 2) NOT NULL DEFAULT 0,
                current_mileage INT NOT NULL DEFAULT 0,
                filled_by VARCHAR(150) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១២. តារាងគ្រប់គ្រងការថែទាំយានយន្ត (Maintenance Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS maintenance_logs (
                id SERIAL PRIMARY KEY,
                vehicle_code VARCHAR(50) NOT NULL,
                maintenance_date DATE NOT NULL,
                service_type VARCHAR(150) NOT NULL,
                description TEXT,
                cost NUMERIC(10, 2) NOT NULL DEFAULT 0,
                service_provider VARCHAR(150) NOT NULL,
                status VARCHAR(50) DEFAULT 'Completed',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៣. តារាងរៀបចំផែនការដឹកជញ្ជូនទំនិញ (Transport Plans)
        await client.query(`
            CREATE TABLE IF NOT EXISTS transport_plans (
                id SERIAL PRIMARY KEY,
                cargo_code VARCHAR(100) NOT NULL,
                vehicle_code VARCHAR(50) NOT NULL,
                origin VARCHAR(150) NOT NULL,
                destination VARCHAR(150) NOT NULL,
                departure_date DATE NOT NULL,
                driver_name VARCHAR(150) NOT NULL,
                notes TEXT,
                status VARCHAR(50) DEFAULT 'Planned',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៤. តារាងត្រួតពិនិត្យកុងតឺន័រខូច (Damaged Containers)
        await client.query(`
            CREATE TABLE IF NOT EXISTS damaged_containers (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                container_size VARCHAR(20) DEFAULT '40''',
                container_type VARCHAR(20) DEFAULT 'DC',
                shipping_line VARCHAR(100),
                inspection_date DATE NOT NULL,
                damage_location VARCHAR(150) NOT NULL,
                severity_level VARCHAR(50) NOT NULL,
                inspector_name VARCHAR(150) NOT NULL,
                description TEXT,
                status VARCHAR(50) DEFAULT 'Pending Repair',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៥. តារាងគ្រប់គ្រងទីតាំងកុងតឺន័រ (Container Yard Locations) - កែប្រែ updated_date ជា TIMESTAMP
        await client.query(`
            CREATE TABLE IF NOT EXISTS container_yard_locations (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                container_size VARCHAR(20) DEFAULT '40''',
                container_type VARCHAR(20) DEFAULT 'DC',
                shipping_line VARCHAR(100),
                block_code VARCHAR(50) NOT NULL,
                row_number INT NOT NULL,
                tier_number INT NOT NULL,
                status VARCHAR(50) DEFAULT 'Stored',
                updated_date TIMESTAMP NOT NULL,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        // ធានាថាALTER TABLE ប្រសិនបើមានតារាងរួចហើយ គឺដូរប្រភេទជា TIMESTAMP តែម្តង
        await client.query(`ALTER TABLE container_yard_locations ALTER COLUMN updated_date TYPE TIMESTAMP USING updated_date::TIMESTAMP;`).catch(() => {});

        // ១៦. តារាងការថែទាំ និងជួសជុលកុងតឺន័រ (Container Repair Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS container_repair_logs (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                container_size VARCHAR(20) DEFAULT '40''',
                container_type VARCHAR(20) DEFAULT 'DC',
                shipping_line VARCHAR(100),
                repair_date DATE NOT NULL,
                block_code VARCHAR(50),
                row_number INT DEFAULT 1,
                tier_number INT DEFAULT 1,
                repair_type VARCHAR(150) NOT NULL,
                cost NUMERIC(10, 2) NOT NULL DEFAULT 0,
                technician_name VARCHAR(150) NOT NULL,
                status VARCHAR(50) DEFAULT 'In Progress',
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៧. តារាងការចេញកុងតឺន័រ (Container Gate-Out)
        await client.query(`
            CREATE TABLE IF NOT EXISTS container_gate_out (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                container_size VARCHAR(20) DEFAULT '40''',
                container_type VARCHAR(20) DEFAULT 'DC',
                shipping_line VARCHAR(100),
                gate_out_date TIMESTAMP NOT NULL,
                truck_plate_number VARCHAR(50) NOT NULL,
                driver_name VARCHAR(150) NOT NULL,
                destination TEXT NOT NULL,
                bill_of_lading VARCHAR(100),
                released_by VARCHAR(100) NOT NULL,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៨. តារាងប្រតិបត្តិការទីលាន (Yard Operations)
        await client.query(`
            CREATE TABLE IF NOT EXISTS yard_operations (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(50) NOT NULL,
                operation_type VARCHAR(100) NOT NULL,
                yard_location VARCHAR(100) NOT NULL,
                operation_date TIMESTAMP NOT NULL,
                equipment_used VARCHAR(100),
                operator_name VARCHAR(100) NOT NULL,
                status VARCHAR(50) NOT NULL,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ១៩. តារាងកត់ត្រាការចូល/ចេញទំនិញ (Cargo Gate-In / Gate-Out)
        await client.query(`
            CREATE TABLE IF NOT EXISTS cargo_gate_logs (
                id SERIAL PRIMARY KEY,
                cargo_code VARCHAR(100) NOT NULL,
                container_number VARCHAR(100),
                gate_type VARCHAR(50) NOT NULL,
                gate_date TIMESTAMP NOT NULL,
                truck_plate_number VARCHAR(50) NOT NULL,
                driver_name VARCHAR(150) NOT NULL,
                company_name VARCHAR(150),
                status VARCHAR(50) DEFAULT 'Completed',
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២០. តារាងគ្រប់គ្រងក្រុមសន្តិសុខ (Security Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS security_logs (
                id SERIAL PRIMARY KEY,
                guard_name VARCHAR(150) NOT NULL,
                shift_time VARCHAR(100) NOT NULL,
                post_location VARCHAR(150) NOT NULL,
                log_date TIMESTAMP NOT NULL,
                event_type VARCHAR(100) NOT NULL,
                status VARCHAR(50),
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២១. តារាងប្រព័ន្ធ WMS / OMS (Warehouse & Order Management Systems)
        await client.query(`
            CREATE TABLE IF NOT EXISTS wms_oms_records (
                id SERIAL PRIMARY KEY,
                item_code VARCHAR(50) NOT NULL,
                item_name VARCHAR(150) NOT NULL,
                system_type VARCHAR(100) NOT NULL,
                quantity INT NOT NULL DEFAULT 0,
                location_status VARCHAR(150) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២២. តារាងគ្រប់គ្រង CCTV និង Network (IT Infrastructure)
        await client.query(`
            CREATE TABLE IF NOT EXISTS it_cctv_networks (
                id SERIAL PRIMARY KEY,
                category VARCHAR(50) NOT NULL,
                name VARCHAR(100) NOT NULL,
                type VARCHAR(100),
                location VARCHAR(150) NOT NULL,
                ip_address VARCHAR(50) NOT NULL,
                status VARCHAR(50) DEFAULT 'Online',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២៣. តារាងមុខតំណែងការងារ (Job Vacancies)
        await client.query(`
            CREATE TABLE IF NOT EXISTS job_vacancies (
                id SERIAL PRIMARY KEY,
                title VARCHAR(150) NOT NULL,
                dept VARCHAR(100) NOT NULL,
                qty INT NOT NULL DEFAULT 1,
                status VARCHAR(50) DEFAULT 'កំពុងស្វែងរក',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២៤. តារាងទំនាក់ទំនងជាមួយអតិថិជន (Customer Relations)
        await client.query(`
            CREATE TABLE IF NOT EXISTS customer_relations (
                id SERIAL PRIMARY KEY,
                customer_name VARCHAR(150) NOT NULL,
                phone VARCHAR(50) NOT NULL,
                contact_type VARCHAR(100) NOT NULL,
                contact_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Pending',
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២៥. តារាងការដោះស្រាយបញ្ហា / ការតវ៉ា (Dispute & Complaint Resolution)
        await client.query(`
            CREATE TABLE IF NOT EXISTS dispute_resolutions (
                id SERIAL PRIMARY KEY,
                complainant_name VARCHAR(150) NOT NULL,
                phone VARCHAR(50) NOT NULL,
                dispute_type VARCHAR(100) NOT NULL,
                severity_level VARCHAR(50) DEFAULT 'Medium',
                dispute_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Pending',
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២៦. តារាងស្វែងរកប្រភព និងការគាំទ្រទូទៅ (Sourcing & General Support)
        await client.query(`
            CREATE TABLE IF NOT EXISTS sourcing_support (
                id SERIAL PRIMARY KEY,
                request_title VARCHAR(150) NOT NULL,
                requester_name VARCHAR(150) NOT NULL,
                category VARCHAR(100) NOT NULL,
                priority_level VARCHAR(50) DEFAULT 'Medium',
                request_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Pending',
                description TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ២៧. តារាងការគ្រប់គ្រងឯកសារគយ (Customs Document Management)
        await client.query(`
            CREATE TABLE IF NOT EXISTS customs_documents (
                id SERIAL PRIMARY KEY,
                document_number VARCHAR(100),
                company_name VARCHAR(150) NOT NULL,
                document_type VARCHAR(100) NOT NULL,
                document_date DATE NOT NULL,
                status VARCHAR(50) DEFAULT 'Pending',
                officer_name VARCHAR(150) NOT NULL,
                reference_no VARCHAR(100),
                notes TEXT,
                pdf_data TEXT,
                has_pdf BOOLEAN DEFAULT FALSE,
                do_pdf_data TEXT,
                has_do_pdf BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`ALTER TABLE customs_documents ADD COLUMN IF NOT EXISTS pdf_data TEXT;`);
        await client.query(`ALTER TABLE customs_documents ADD COLUMN IF NOT EXISTS has_pdf BOOLEAN DEFAULT FALSE;`);
        await client.query(`ALTER TABLE customs_documents ADD COLUMN IF NOT EXISTS do_pdf_data TEXT;`);
        await client.query(`ALTER TABLE customs_documents ADD COLUMN IF NOT EXISTS has_do_pdf BOOLEAN DEFAULT FALSE;`);
        await client.query(`ALTER TABLE customs_documents DROP CONSTRAINT IF EXISTS customs_documents_document_number_key;`).catch(() => {});

        // ២៨. តារាងការគ្រប់គ្រងបញ្ចូលទិន្នន័យប្រព័ន្ធគយ (Customs System Data Management)
        await client.query(`
            CREATE TABLE IF NOT EXISTS customs_system_data (
                id SERIAL PRIMARY KEY,
                sys_code VARCHAR(100) UNIQUE NOT NULL,
                company_name VARCHAR(150) NOT NULL,
                transaction_type VARCHAR(150) NOT NULL,
                entry_date DATE NOT NULL,
                system_status VARCHAR(50) DEFAULT 'Pending',
                operator_name VARCHAR(150) NOT NULL,
                reference_number VARCHAR(100),
                customs_office VARCHAR(150),
                remarks TEXT,
                pdf_data TEXT,
                has_pdf BOOLEAN DEFAULT FALSE,
                manifest_pdf_data TEXT,
                has_manifest_pdf BOOLEAN DEFAULT FALSE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`ALTER TABLE customs_system_data ADD COLUMN IF NOT EXISTS pdf_data TEXT;`);
        await client.query(`ALTER TABLE customs_system_data ADD COLUMN IF NOT EXISTS has_pdf BOOLEAN DEFAULT FALSE;`);
        await client.query(`ALTER TABLE customs_system_data ADD COLUMN IF NOT EXISTS manifest_pdf_data TEXT;`);
        await client.query(`ALTER TABLE customs_system_data ADD COLUMN IF NOT EXISTS has_manifest_pdf BOOLEAN DEFAULT FALSE;`);

        // ២៩. តារាងអ្នកកាន់ឯកសារគយ (Document Controller / Handler)
        await client.query(`
            CREATE TABLE IF NOT EXISTS document_handlers (
                id SERIAL PRIMARY KEY,
                handler_name VARCHAR(150) NOT NULL,
                handler_code VARCHAR(100) NOT NULL,
                handler_role VARCHAR(150) NOT NULL,
                assigned_doc_ref VARCHAR(100) NOT NULL,
                assignment_date DATE NOT NULL,
                handler_status VARCHAR(50) DEFAULT 'Active',
                remarks TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៣០. តារាងគ្រប់គ្រងឃ្លាំងទំនិញពន្ធដារ (Bonded Warehouse Records - BWH)
        await client.query(`
            CREATE TABLE IF NOT EXISTS bonded_warehouse_records (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                vehicle_vin VARCHAR(100),
                cargo_name VARCHAR(255) NOT NULL,
                owner_name VARCHAR(255) NOT NULL,
                movement_type VARCHAR(50) NOT NULL,
                record_date TIMESTAMP NOT NULL,
                days_in_bonded INT DEFAULT 0,
                customs_status VARCHAR(150) NOT NULL,
                duty_paid_date DATE,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        
        await client.query(`
            ALTER TABLE bonded_warehouse_records ADD COLUMN IF NOT EXISTS days_in_bonded INT DEFAULT 0;
            ALTER TABLE bonded_warehouse_records ADD COLUMN IF NOT EXISTS vehicle_vin VARCHAR(100);
            ALTER TABLE bonded_warehouse_records ADD COLUMN IF NOT EXISTS previous_days INT DEFAULT 0;
            ALTER TABLE bonded_warehouse_records ADD COLUMN IF NOT EXISTS duty_paid_date DATE;
        `);

        // ៣១. តារាងត្រួតពិនិត្យស្តុកទំនិញមិនទាន់បង់ពន្ធ (Duty-Unpaid Inventory Monitoring)
        await client.query(`
            CREATE TABLE IF NOT EXISTS duty_unpaid_inventory (
                id SERIAL PRIMARY KEY,
                container_number VARCHAR(100) NOT NULL,
                vehicle_vin VARCHAR(100),
                cargo_name VARCHAR(255) NOT NULL,
                owner_name VARCHAR(255) NOT NULL,
                bonded_record_id INT REFERENCES bonded_warehouse_records(id) ON DELETE CASCADE,
                entry_date DATE NOT NULL,
                quantity INT NOT NULL DEFAULT 0,
                unit VARCHAR(50) NOT NULL DEFAULT 'Pallets',
                tax_status VARCHAR(100) DEFAULT 'Pending Duty Payment',
                warehouse_location VARCHAR(150) NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`ALTER TABLE duty_unpaid_inventory ADD COLUMN IF NOT EXISTS vehicle_vin VARCHAR(100);`);

        // ៣២. តារាងអ្នកប្រើប្រាស់ប្រព័ន្ធ (System Users & Roles)
        await client.query(`
            CREATE TABLE IF NOT EXISTS system_users (
                id SERIAL PRIMARY KEY,
                username VARCHAR(100) UNIQUE NOT NULL,
                password VARCHAR(100) NOT NULL,
                full_name VARCHAR(150) NOT NULL,
                role VARCHAR(50) NOT NULL DEFAULT 'STAFF',
                dept_id VARCHAR(100) NOT NULL,
                status VARCHAR(50) DEFAULT 'Active',
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
        await client.query(`ALTER TABLE system_users ADD COLUMN IF NOT EXISTS status VARCHAR(50) DEFAULT 'Active';`);

        // ៣៣. តារាងគ្រប់គ្រងឯកសារ និងលិខិតអនុញ្ញាតគយ (Customs Permit & Document Control BWH)
        await client.query(`
            CREATE TABLE IF NOT EXISTS customs_permit_records (
                id SERIAL PRIMARY KEY,
                permit_number VARCHAR(100) NOT NULL,
                bonded_record_id INT REFERENCES bonded_warehouse_records(id) ON DELETE CASCADE,
                container_number VARCHAR(100) NOT NULL,
                vehicle_vin VARCHAR(100),
                customs_reg_number VARCHAR(100),
                manifest_number VARCHAR(100),
                doc_type VARCHAR(10),
                cargo_description VARCHAR(255) NOT NULL,
                company_name VARCHAR(255) NOT NULL,
                permit_type VARCHAR(100) NOT NULL,
                issue_date DATE NOT NULL,
                expiry_date DATE,
                status VARCHAR(100) DEFAULT 'Active',
                officer_name VARCHAR(150) NOT NULL,
                notes TEXT,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៣៤. តារាងប្រវត្តិសកម្មភាពប្រព័ន្ធ (Activity Logs)
        await client.query(`
            CREATE TABLE IF NOT EXISTS activity_logs (
                id SERIAL PRIMARY KEY,
                username VARCHAR(150) NOT NULL,
                action_type VARCHAR(100) NOT NULL,
                details TEXT NOT NULL,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);

        // ៣៥. តារាងគ្រប់គ្រងវិក្កយបត្រ (Tax & Commercial Invoices)
        await client.query(`
            CREATE TABLE IF NOT EXISTS tax_invoices (
                id SERIAL PRIMARY KEY,
                entity_code VARCHAR(20) NOT NULL DEFAULT 'ANT',
                invoice_type VARCHAR(50) NOT NULL,
                invoice_no VARCHAR(100) NOT NULL,
                charge_to VARCHAR(255),
                seal_no VARCHAR(100),
                booking_no VARCHAR(100),
                address_kh TEXT,
                address TEXT,
                container_no VARCHAR(100),
                remark TEXT,
                inv_date VARCHAR(100),
                date_out VARCHAR(100),
                truck_out VARCHAR(100),
                truck_in VARCHAR(100),
                owner VARCHAR(255),
                booking_by VARCHAR(255),
                size VARCHAR(50),
                note TEXT,
                items JSONB,
                subtotal NUMERIC(10, 2) DEFAULT 0,
                exch_rate NUMERIC(10, 2) DEFAULT 4085,
                vat_amount NUMERIC(10, 2) DEFAULT 0,
                grand_total_usd NUMERIC(10, 2) DEFAULT 0,
                grand_total_khr NUMERIC(12, 2) DEFAULT 0,
                created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            );
        `);
   
        await client.query(`ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS entity_code VARCHAR(20) NOT NULL DEFAULT 'ANT';`);
        await client.query(`ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS date_out VARCHAR(100);`);
        await client.query(`ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS note TEXT;`);
        await client.query(`ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS address_kh TEXT;`);
        await client.query(`ALTER TABLE tax_invoices ADD COLUMN IF NOT EXISTS address TEXT;`);

        await client.query(`ALTER TABLE customs_permit_records DROP CONSTRAINT IF EXISTS customs_permit_records_permit_number_key;`).catch(() => {});
        await client.query(`ALTER TABLE customs_permit_records ADD COLUMN IF NOT EXISTS vehicle_vin VARCHAR(100);`);
        await client.query(`ALTER TABLE customs_permit_records ADD COLUMN IF NOT EXISTS customs_reg_number VARCHAR(100);`);
        await client.query(`ALTER TABLE customs_permit_records ADD COLUMN IF NOT EXISTS manifest_number VARCHAR(100);`);
        await client.query(`ALTER TABLE customs_permit_records ADD COLUMN IF NOT EXISTS doc_type VARCHAR(10);`);

        // បញ្ចូលគណនី Default ចូល Database ស្វ័យប្រវត្ត
        const checkUser = await client.query('SELECT COUNT(*) FROM system_users');
        if (parseInt(checkUser.rows[0].count) === 0) {
            await client.query(`
                INSERT INTO system_users (username, password, full_name, role, dept_id, status) VALUES
                ('admin', '123456', 'អភិបាលប្រព័ន្ធ (System Admin)', 'ADMIN', 'ALL', 'Active'),
                ('hr_user', '123456', 'មន្ត្រីធនធានមនុស្ស', 'STAFF', 'HR_ADMIN', 'Active'),
                ('acc_user', '123456', 'មន្ត្រីគណនេយ្យ', 'STAFF', 'ACC_FIN', 'Active'),
                ('transport_user', '123456', 'មន្ត្រីដឹកជញ្ជូន', 'STAFF', 'TRANSPORT', 'Active'),
                ('container_user', '123456', 'មន្ត្រីកុងតឺន័រ', 'STAFF', 'CONTAINER_MGT', 'Active'),
                ('tech_user', '123456', 'មន្ត្រីទីលាន', 'STAFF', 'TECH_STUFFING', 'Active'),
                ('it_user', '123456', 'មន្ត្រី IT', 'STAFF', 'IT_SYSTEMS', 'Active'),
                ('cs_user', '123456', 'មន្ត្រីសេវាកម្មអតិថិជន', 'STAFF', 'CUSTOMER_SVC', 'Active'),
                ('doc_user', '123456', 'មន្ត្រីឯកសារគយ', 'STAFF', 'FACILITIES', 'Active'),
                ('bwh_user', '123456', 'មន្ត្រីឃ្លាំងពន្ធដារ', 'STAFF', 'BONDED_WH', 'Active');
            `);
        }

        await client.query('COMMIT');
        console.log('Database tables initialized successfully.');
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error initializing database tables:', err);
    } finally {
        client.release();
    }
}

// ==========================================
// API Routes: Authentication (Login)
// ==========================================
app.post('/api/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM system_users WHERE username = $1 AND password = $2', [username, password]);
        if (result.rows.length === 0) {
            return res.status(401).json({ success: false, error: 'ឈ្មោះគណនី ឬពាក្យសម្ងាត់មិនត្រឹមត្រូវ!' });
        }
        
        const user = result.rows[0];
        if (user.status && user.status.toLowerCase() !== 'active') {
            return res.status(403).json({ success: false, error: 'គណនីនេះត្រូវបានផ្អាក ឬបិទសិទ្ធិរួចហើយ!' });
        }

        res.json({ success: true, user });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.post('/api/auth/login', async (req, res) => {
    const { username, password } = req.body;
    try {
        const result = await pool.query('SELECT * FROM system_users WHERE username = $1 AND password = $2', [username, password]);
        if (result.rows.length === 0) {
            return res.status(401).json({ success: false, error: 'ឈ្មោះគណនី ឬពាក្យសម្ងាត់មិនត្រឹមត្រូវ!' });
        }
        
        const user = result.rows[0];
        if (user.status && user.status.toLowerCase() !== 'active') {
            return res.status(403).json({ success: false, error: 'គណនីនេះត្រូវបានផ្អាក ឬបិទសិទ្ធិរួចហើយ!' });
        }

        res.json({ success: true, user });
    } catch (err) {
        console.error('Login error:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

// Self-Ping
const RENDER_EXTERNAL_URL = process.env.RENDER_EXTERNAL_URL;
if (RENDER_EXTERNAL_URL) {
    setInterval(() => {
        axios.get(`${RENDER_EXTERNAL_URL}/api/run-cron`)
            .then(() => console.log('🔄 [Self-Ping] Server triggered successfully!'))
            .catch(err => console.error('⚠️ [Self-Ping Error]:', err.message));
    }, 10 * 60 * 1000);
}

// ==========================================
// API Routes: Register
// ==========================================
app.post('/api/auth/register', async (req, res) => {
    const { username, password, full_name, role, dept_id } = req.body;
    try {
        const query = `
            INSERT INTO system_users (username, password, full_name, role, dept_id, status)
            VALUES ($1, $2, $3, $4, $5, 'Active') RETURNING id, username, full_name, role, dept_id, status;
        `;
        const values = [username, password, full_name, role || 'STAFF', dept_id || 'HR_ADMIN'];
        const result = await pool.query(query, values);

        res.json({ success: true, message: 'បង្កើត User ដោយជោគជ័យ', user: result.rows[0] });
    } catch (err) {
        console.error('Register error:', err);
        res.status(400).json({ success: false, error: 'ឈ្មោះគណនី (Username) នេះមានរួចហើយ ឬមានបញ្ហា!' });
    }
});

app.post('/api/users', async (req, res) => {
    const { username, password, full_name, role, dept_id } = req.body;
    try {
        const query = `
            INSERT INTO system_users (username, password, full_name, role, dept_id, status)
            VALUES ($1, $2, $3, $4, $5, 'Active') RETURNING id, username, full_name, role, dept_id, status;
        `;
        const values = [username, password, full_name, role || 'STAFF', dept_id || 'HR_ADMIN'];
        const result = await pool.query(query, values);

        res.json({ success: true, message: 'បង្កើត User ដោយជោគជ័យ', user: result.rows[0] });
    } catch (err) {
        console.error('Register error:', err);
        res.status(400).json({ success: false, error: 'ឈ្មោះគណនី (Username) នេះមានរួចហើយ ឬមានបញ្ហា!' });
    }
});

// ==========================================
// API Routes: User Management
// ==========================================
app.get('/api/users', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, username, full_name, role, dept_id, status, created_at FROM system_users ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching users:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// 🌟 API Route: បុគ្គលិកប្តូរពាក្យសម្ងាត់ដោយខ្លួនឯង (Change Password)
app.put('/api/users/:id/change-password', async (req, res) => {
    const { id } = req.params;
    const { oldPassword, newPassword } = req.body;

    if (!oldPassword || !newPassword) {
        return res.status(400).json({ success: false, error: 'សូមបញ្ចូលពាក្យសម្ងាត់ចាស់ និងពាក្យសម្ងាត់ថ្មី!' });
    }

    try {
        const userResult = await pool.query('SELECT id, username, password FROM system_users WHERE id = $1', [id]);
        if (userResult.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញគណនីនេះទេ!' });
        }

        const user = userResult.rows[0];
        if (user.password !== oldPassword) {
            return res.status(401).json({ success: false, error: 'ពាក្យសម្ងាត់បច្ចុប្បន្នមិនត្រឹមត្រូវ!' });
        }

        await pool.query('UPDATE system_users SET password = $1 WHERE id = $2', [newPassword, id]);

        await pool.query(
            'INSERT INTO activity_logs (username, action_type, details) VALUES ($1, $2, $3)',
            [user.username, 'CHANGE_PASSWORD', `បានប្តូរពាក្យសម្ងាត់គណនី (User ID: ${id})`]
        ).catch(() => {});

        res.json({ success: true, message: 'បានប្តូរពាក្យសម្ងាត់ថ្មីដោយជោគជ័យ!' });
    } catch (err) {
        console.error('Error changing password:', err);
        res.status(500).json({ success: false, error: 'មានបញ្ហាក្នុងការផ្លាស់ប្តូរពាក្យសម្ងាត់!' });
    }
});

// 🌟 API Route: Admin Reset ពាក្យសម្ងាត់ឱ្យបុគ្គលិក (Reset Password)
app.put('/api/users/:id/reset-password', async (req, res) => {
    const { id } = req.params;
    const { newPassword } = req.body;

    if (!newPassword) {
        return res.status(400).json({ success: false, error: 'សូមបញ្ចូលពាក្យសម្ងាត់ថ្មី!' });
    }

    try {
        const result = await pool.query(
            'UPDATE system_users SET password = $1 WHERE id = $2 RETURNING id, username;',
            [newPassword, id]
        );

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញគណនីនេះទេ!' });
        }

        await pool.query(
            'INSERT INTO activity_logs (username, action_type, details) VALUES ($1, $2, $3)',
            ['ADMIN', 'RESET_PASSWORD', `Admin បាន Reset ពាក្យសម្ងាត់សម្រាប់គណនី ${result.rows[0].username} (ID: ${id})`]
        ).catch(() => {});

        res.json({ success: true, message: 'បាន Reset ពាក្យសម្ងាត់ដោយជោគជ័យ!' });
    } catch (err) {
        console.error('Error resetting password:', err);
        res.status(500).json({ success: false, error: 'មានបញ្ហាក្នុងការ Reset ពាក្យសម្ងាត់!' });
    }
});

// ==========================================
// API Routes: ប្រវត្តិសកម្មភាពប្រព័ន្ធ (Activity Logs APIs)
// ==========================================
app.get('/api/fleet/cargo-gates/:id/activities', async (req, res) => {
    const { id } = req.params;
    try {
        const query = `
            SELECT * FROM activity_logs 
            WHERE details ILIKE $1 
            ORDER BY id DESC LIMIT 50
        `;
        const result = await pool.query(query, [`%Cargo ID: ${id}%`]);
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching activity logs:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/fleet/activity-logs', async (req, res) => {
    const { username, action_type, details } = req.body;
    try {
        const query = `
            INSERT INTO activity_logs (username, action_type, details) 
            VALUES ($1, $2, $3) RETURNING *;
        `;
        const values = [username || 'បុគ្គលិកប្រតិបត្តិករ', action_type, details];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving activity log:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// API Routes: គ្រប់គ្រងបញ្ជីវិក្កយបត្រ (Invoice List APIs)
// ==========================================
app.get('/api/tax-invoices', async (req, res) => {
    const entityParam = (req.query.entity || req.query.branch || '').toString().trim().toUpperCase();
    try {
        const result = await pool.query('SELECT * FROM tax_invoices ORDER BY id DESC');
        if (entityParam === 'ANT' || entityParam === 'ANT1') {
            const filtered = result.rows.filter(row => normalizeEntityCode(row.entity_code, row.invoice_no) === entityParam);
            return res.json(filtered);
        }
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching tax invoices:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.get('/api/tax-invoices/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT * FROM tax_invoices WHERE id = $1', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញវិក្កយបត្រនេះទេ' });
        }
        res.json(result.rows[0]);
    } catch (err) {
        console.error('Error fetching single invoice:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.delete('/api/tax-invoices/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM tax_invoices WHERE id = $1 RETURNING *;', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញវិក្កយបត្រនេះទេ' });
        }
        res.json({ success: true, message: 'បានលុបវិក្កយបត្រដោយជោគជ័យ!' });
    } catch (err) {
        console.error('Error deleting invoice:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.get('/invoice-list.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'invoice-list.html'));
});
app.get('/views/invoice-list.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'invoice-list.html'));
});

// ==========================================
// API Routes: ស្ថិតិវិក្កយបត្រ និងការរក្សាទុកវិក្កយបត្រ
// ==========================================
app.get('/api/invoices/stats', async (req, res) => {
    const { customerName } = req.query;
    const entityParam = (req.query.entity || req.query.branch || '').toString().trim().toUpperCase();
    if (!customerName) {
        return res.status(400).json({ success: false, error: 'សូមបញ្ជាក់ឈ្មោះអតិថិជន (Charge To)' });
    }

    try {
        const query = `
            SELECT *
            FROM tax_invoices 
            WHERE charge_to ILIKE $1
        `;
        const result = await pool.query(query, [`%${customerName.trim()}%`]);
        const rows = (entityParam === 'ANT' || entityParam === 'ANT1')
            ? result.rows.filter(row => normalizeEntityCode(row.entity_code, row.invoice_no) === entityParam)
            : result.rows;

        const totalInvoices = rows.length;
        const totalAmountUsd = rows.reduce((sum, row) => sum + (parseFloat(row.grand_total_usd) || 0), 0);
        
        res.json({
            success: true,
            total_invoices: totalInvoices,
            total_amount_usd: totalAmountUsd
        });
    } catch (err) {
        console.error('Error fetching customer invoice stats:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.post('/api/tax-invoices', async (req, res) => {
    const {
        entity_code, branch_code, invoice_type, invoice_no, charge_to, seal_no, address_kh, address, container_no,
        remark, inv_date, date_out, truck_out, truck_in, owner, booking_by, size, note,
        items, subtotal, exch_rate, vat_amount, grand_total_usd, grand_total_khr
    } = req.body;

    const resolvedEntity = normalizeEntityCode(entity_code || branch_code, invoice_no);

    try {
        const query = `
            INSERT INTO tax_invoices (
                entity_code, invoice_type, invoice_no, charge_to, seal_no, address_kh, address, container_no,
                remark, inv_date, date_out, truck_out, truck_in, owner, booking_by, size, note,
                items, subtotal, exch_rate, vat_amount, grand_total_usd, grand_total_khr
            ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
            RETURNING *;
        `;
        const values = [
            resolvedEntity, invoice_type || 'TAX_INVOICE', invoice_no, charge_to, seal_no, address_kh || null, address || null, container_no,
            remark, inv_date, date_out || null, truck_out, truck_in, owner, booking_by, size, note || null,
            JSON.stringify(items || []), subtotal || 0, exch_rate || 4085, vat_amount || 0,
            grand_total_usd || 0, grand_total_khr || 0
        ];

        const result = await pool.query(query, values);
        res.json({ success: true, message: 'បានរក្សាទុកវិក្កយបត្រដោយជោគជ័យ!', data: result.rows[0] });
    } catch (err) {
        console.error('Error saving tax invoice:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

app.put('/api/tax-invoices/:id', async (req, res) => {
    const { id } = req.params;
    const {
        entity_code, branch_code, invoice_type, invoice_no, charge_to, seal_no, address_kh, address, container_no,
        remark, inv_date, date_out, truck_out, truck_in, owner, booking_by, size, note,
        items, subtotal, exch_rate, vat_amount, grand_total_usd, grand_total_khr
    } = req.body;

    const resolvedEntity = normalizeEntityCode(entity_code || branch_code, invoice_no);

    try {
        const query = `
            UPDATE tax_invoices 
            SET entity_code = $1, invoice_type = $2, invoice_no = $3, charge_to = $4, seal_no = $5, 
                address_kh = $6, address = $7, container_no = $8, remark = $9, inv_date = $10, date_out = $11,
                truck_out = $12, truck_in = $13, owner = $14, booking_by = $15, 
                size = $16, note = $17, items = $18, subtotal = $19, exch_rate = $20, 
                vat_amount = $21, grand_total_usd = $22, grand_total_khr = $23
            WHERE id = $24 
            RETURNING *;
        `;
        const values = [
            resolvedEntity, invoice_type || 'TAX_INVOICE', invoice_no, charge_to, seal_no, address_kh || null, address || null, container_no,
            remark, inv_date, date_out || null, truck_out, truck_in, owner, booking_by, size, note || null,
            JSON.stringify(items || []), subtotal || 0, exch_rate || 4085, vat_amount || 0,
            grand_total_usd || 0, grand_total_khr || 0, id
        ];

        const result = await pool.query(query, values);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញវិក្កយបត្រដែលត្រូវកែប្រែទេ' });
        }

        res.json({ success: true, message: 'បានកែប្រែវិក្កយបត្រដោយជោគជ័យ!', data: result.rows[0] });
    } catch (err) {
        console.error('Error updating tax invoice:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

app.put('/api/users/:id', async (req, res) => {
    const { id } = req.params;
    const { status, password, full_name, role, dept_id } = req.body;
    try {
        let query = 'UPDATE system_users SET ';
        let fields = [];
        let values = [];
        let idx = 1;

        if (status) { fields.push(`status = $${idx++}`); values.push(status); }
        if (password) { fields.push(`password = $${idx++}`); values.push(password); }
        if (full_name) { fields.push(`full_name = $${idx++}`); values.push(full_name); }
        if (role) { fields.push(`role = $${idx++}`); values.push(role); }
        if (dept_id) { fields.push(`dept_id = $${idx++}`); values.push(dept_id); }

        if (fields.length === 0) {
            return res.status(400).json({ success: false, error: 'គ្មានទិន្នន័យត្រូវកែប្រែទេ' });
        }

        query += fields.join(', ') + ` WHERE id = $${idx} RETURNING id, username, full_name, role, dept_id, status;`;
        values.push(id);

        const result = await pool.query(query, values);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញ User នេះទេ' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating user:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

// 🌟 កូដ Backend សម្រាប់លុបទិន្នន័យ Delivered លើសពី 7 ថ្ងៃដោយស្វ័យប្រវត្តិ (ដូរពី db.query មកជា pool.query)
function cleanOldDeliveredCargo() {
    const deleteQuery = "DELETE FROM cargo_gates WHERE status = 'Delivered' AND gate_date < NOW() - INTERVAL 7 DAY";
    pool.query(deleteQuery, (err, result) => {
        if (err) {
            console.error('Error auto-deleting old delivered cargo:', err);
        } else if (result.affectedRows > 0 || (result.rowCount && result.rowCount > 0)) {
            console.log(`Auto-deleted old delivered cargo records.`);
        }
    });
}

// ហៅឱ្យវាពិនិត្យលុបពេល Server ចាប់ផ្តើមដំណើរការ និងរៀងរាល់ ២៤ម៉ោងម្តង
cleanOldDeliveredCargo();
setInterval(cleanOldDeliveredCargo, 24 * 60 * 60 * 1000); // រៀងរាល់ ២៤ ម៉ោង

// ==========================================
// API Routes: កែប្រែ និងលុបចំណាយ (Expenses)
// ==========================================
app.put('/api/expenses/:id', async (req, res) => {
    const { id } = req.params;
    const { expense_date, category, description, amount, paid_to } = req.body;
    try {
        const query = `
            UPDATE expenses 
            SET expense_date = $1, category = $2, description = $3, amount = $4, paid_to = $5
            WHERE id = $6 
            RETURNING *;
        `;
        const values = [expense_date, category, description || null, parseFloat(amount) || 0, paid_to, id];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យចំណាយនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating expense:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យចំណាយ: ' + err.message });
    }
});

app.delete('/api/expenses/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM expenses WHERE id = $1 RETURNING *;', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យចំណាយនេះទេ' });
        }
        res.json({ success: true, message: 'បានលុបទិន្នន័យចំណាយដោយជោគជ័យ' });
    } catch (err) {
        console.error('Error deleting expense:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការលុបទិន្នន័យចំណាយ' });
    }
});

// Accounts Receivable updates
app.put('/api/receivables/:id', async (req, res) => {
    const { id } = req.params;
    const { customer_name, amount, invoice_date, due_date, status, description } = req.body;
    try {
        const query = `
            UPDATE accounts_receivable 
            SET customer_name = $1, amount = $2, invoice_date = $3, due_date = $4, status = $5, description = $6
            WHERE id = $7 
            RETURNING *;
        `;
        const values = [customer_name, parseFloat(amount) || 0, invoice_date, due_date, status || 'Pending', description || null, id];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យគណនេយ្យទទួលនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating receivable:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យ: ' + err.message });
    }
});

app.delete('/api/receivables/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM accounts_receivable WHERE id = $1 RETURNING *;', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យគណនេយ្យទទួលនេះទេ' });
        }
        res.json({ success: true, message: 'បានលុបទិន្នន័យដោយជោគជ័យ' });
    } catch (err) {
        console.error('Error deleting receivable:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការលុបទិន្នន័យ' });
    }
});

// Revenue Updates
app.put('/api/revenues/:id', async (req, res) => {
    const { id } = req.params;
    const { revenue_date, category, description, amount, received_by } = req.body;
    try {
        const query = `
            UPDATE revenues 
            SET revenue_date = $1, category = $2, description = $3, amount = $4, received_by = $5
            WHERE id = $6 
            RETURNING *;
        `;
        const result = await pool.query(query, [revenue_date, category, description, parseFloat(amount) || 0, received_by, id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យប្រាក់ចំណូលនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating revenue:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យប្រាក់ចំណូល' });
    }
});

app.delete('/api/revenues/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM revenues WHERE id = $1 RETURNING *;', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យប្រាក់ចំណូលនេះទេ' });
        }
        res.json({ success: true, message: 'បានលុបទិន្នន័យដោយជោគជ័យ' });
    } catch (err) {
        console.error('Error deleting revenue:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការលុបទិន្នន័យ' });
    }
});

app.put('/api/users/:id/status', async (req, res) => {
    const { id } = req.params;
    const { status } = req.body;
    try {
        const query = 'UPDATE system_users SET status = $1 WHERE id = $2 RETURNING id, username, full_name, role, dept_id, status;';
        const result = await pool.query(query, [status, id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញ User នេះទេ' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating user status:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

function isDutyPaidStatusText(statusText) {
    const raw = String(statusText || '').toLowerCase();
    return raw.includes('បានបង់ពន្ធរួច') || raw.includes('duty paid') || raw.includes('released') || raw.includes('paid');
}

app.put('/api/bwh-records/:id/renew', async (req, res) => {
    const { id } = req.params;
    const { record_date, current_days } = req.body;
    try {
        const query = `
            UPDATE bonded_warehouse_records 
            SET previous_days = COALESCE(previous_days, 0) + $1, 
                record_date = $2,
                duty_paid_date = NULL
            WHERE id = $3
        `;
        await pool.query(query, [current_days, record_date, id]);
        res.json({ success: true, message: 'បានបន្តកាលបរិច្ឆេទថ្មី និងរក្សាទុកប្រវត្តិដោយជោគជ័យ!' });
    } catch (err) {
        console.error('Error renewing BWH record:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// API Routes: Cargo Gates
// ==========================================
app.get('/api/fleet/cargo-gates', async (req, res) => {
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS cargo_gates (
                id SERIAL PRIMARY KEY,
                cargo_code VARCHAR(100),
                container_number VARCHAR(100),
                gate_type VARCHAR(100),
                gate_date TIMESTAMP WITH TIME ZONE,
                owner_name VARCHAR(150),
                container_qty VARCHAR(50),
                company_name VARCHAR(150),
                status VARCHAR(100),
                notes TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        const result = await pool.query('SELECT * FROM cargo_gates ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('❌ [Cargo Gate Get Error]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.post('/api/fleet/cargo-gates', async (req, res) => {
    const { cargo_code, container_number, gate_type, gate_date, owner_name, container_qty, company_name, status, notes } = req.body;
    try {
        await pool.query(`
            CREATE TABLE IF NOT EXISTS cargo_gates (
                id SERIAL PRIMARY KEY,
                cargo_code VARCHAR(100),
                container_number VARCHAR(100),
                gate_type VARCHAR(100),
                gate_date TIMESTAMP WITH TIME ZONE,
                owner_name VARCHAR(150),
                container_qty VARCHAR(50),
                company_name VARCHAR(150),
                status VARCHAR(100),
                notes TEXT,
                created_at TIMESTAMP WITH TIME ZONE DEFAULT CURRENT_TIMESTAMP
            );
        `);
        const result = await pool.query(
            `INSERT INTO cargo_gates (cargo_code, container_number, gate_type, gate_date, owner_name, container_qty, company_name, status, notes) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *;`,
            [cargo_code, container_number, gate_type, gate_date, owner_name, container_qty, company_name, status, notes]
        );
        res.json({ success: true, message: 'បានរក្សាទុកទិន្នន័យដោយជោគជ័យ!', data: result.rows[0] });
    } catch (err) {
        console.error('❌ [Cargo Gate Insert Error]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.put('/api/fleet/cargo-gates/:id', async (req, res) => {
    const { id } = req.params;
    const { cargo_code, container_number, gate_type, gate_date, owner_name, container_qty, company_name, status, notes } = req.body;
    try {
        const result = await pool.query(
            `UPDATE cargo_gates SET cargo_code = $1, container_number = $2, gate_type = $3, gate_date = $4, owner_name = $5, container_qty = $6, company_name = $7, status = $8, notes = $9 WHERE id = $10 RETURNING *;`,
            [cargo_code, container_number, gate_type, gate_date, owner_name, container_qty, company_name, status, notes, id]
        );
        res.json({ success: true, message: 'បានកែប្រែទិន្នន័យដោយជោគជ័យ!', data: result.rows[0] });
    } catch (err) {
        console.error('❌ [Cargo Gate Update Error]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/fleet/cargo-gates/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM cargo_gates WHERE id = $1', [id]);
        res.json({ success: true, message: 'បានលុបដោយជោគជ័យ!' });
    } catch (err) {
        console.error('❌ [Cargo Gate Delete Error]:', err.message);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// API Routes: Customs Permit & Document Control (BWH)
// ==========================================
app.get('/api/customs-permits', async (req, res) => {
    try {
        const query = `
            SELECT cpr.*, bwr.movement_type, bwr.customs_status as bwh_status, bwr.vehicle_vin as bwh_vin
            FROM customs_permit_records cpr
            LEFT JOIN bonded_warehouse_records bwr ON cpr.bonded_record_id = bwr.id
            ORDER BY cpr.id DESC;
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching customs permits:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/customs-permits', async (req, res) => {
    const { 
        permit_number, bonded_record_id, container_number, vehicle_vin, 
        customs_reg_number, manifest_number, doc_type,
        cargo_description, company_name, permit_type, issue_date, expiry_date, status, officer_name, notes 
    } = req.body;
    
    try {
        if (vehicle_vin && permit_number) {
            const checkExist = await pool.query(
                'SELECT id FROM customs_permit_records WHERE permit_number = $1 AND vehicle_vin = $2',
                [permit_number, vehicle_vin]
            );
            if (checkExist.rows.length > 0) {
                return res.status(400).json({ success: false, error: 'លេខលិខិតអនុញ្ញាត និងលេខតួឡាន (VIN) នេះមានរួចហើយក្នុងប្រព័ន្ធ!' });
            }
        }

        const query = `
            INSERT INTO customs_permit_records 
            (permit_number, bonded_record_id, container_number, vehicle_vin, customs_reg_number, manifest_number, doc_type, cargo_description, company_name, permit_type, issue_date, expiry_date, status, officer_name, notes)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15) RETURNING *;
        `;
        const values = [
            permit_number,
            bonded_record_id || null,
            container_number || 'N/A',
            vehicle_vin || null,
            customs_reg_number || null,
            manifest_number || null,
            doc_type || 'I',
            cargo_description,
            company_name,
            permit_type,
            issue_date,
            expiry_date || null,
            status || 'Active',
            officer_name,
            notes || null
        ];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving customs permit:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

app.delete('/api/customs-permits/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM customs_permit_records WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting customs permit:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/customs-permits/:id', async (req, res) => {
    const { id } = req.params;
    const { 
        permit_number, bonded_record_id, container_number, vehicle_vin, 
        customs_reg_number, manifest_number, doc_type,
        cargo_description, company_name, permit_type, issue_date, expiry_date, status, officer_name, notes 
    } = req.body;

    try {
        const query = `
            UPDATE customs_permit_records 
            SET permit_number = $1, bonded_record_id = $2, container_number = $3, vehicle_vin = $4, 
                customs_reg_number = $5, manifest_number = $6, doc_type = $7, cargo_description = $8, 
                company_name = $9, permit_type = $10, issue_date = $11, expiry_date = $12, status = $13, officer_name = $14, notes = $15
            WHERE id = $16 RETURNING *;
        `;
        const values = [
            permit_number || null,
            bonded_record_id || null,
            container_number || 'N/A',
            vehicle_vin || null,
            customs_reg_number,
            manifest_number || null,
            doc_type || 'I',
            cargo_description,
            company_name,
            permit_type,
            issue_date,
            expiry_date || null,
            status || 'Active',
            officer_name,
            notes || null,
            id
        ];
        const result = await pool.query(query, values);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating customs permit:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

// ==========================================
// HTML Routes សម្រាប់បើកទំព័រ Views ផ្សេងៗ
// ==========================================
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'index.html'));
});

app.get('/billing-cashier.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'billing-cashier.html'));
});

app.get('/views/hr-in-out.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'hr-in-out.html'));
});

app.get('/views/hr-asset.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'hr-asset.html'));
});

app.get('/views/hr-management.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'hr-management.html'));
});

app.get('/views/hr-payroll.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'hr-payroll.html'));
});

app.get('/views/hr-revenue.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'hr-revenue.html'));
});

app.get('/views/acc-revenue.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'acc-revenue.html'));
});

app.get('/views/acc-receivable.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'acc-receivable.html'));
});

app.get('/views/acc-finance.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'acc-finance.html'));
});

app.get('/views/acc-control.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'acc-control.html'));
});

app.get('/views/fleet-dispatch.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'fleet-dispatch.html'));
});

app.get('/views/fleet-fuel-maintenance.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'fleet-fuel-maintenance.html'));
});

app.get('/views/transport-planning.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'transport-planning.html'));
});

app.get('/views/damaged-container.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'damaged-container.html'));
});

app.get('/views/container-yard.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'container-yard.html'));
});

app.get('/views/container-stock.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'container-stock.html'));
});

app.get('/views/container-repair.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'container-repair.html'));
});

app.get('/views/container-gate-out.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'container-gate-out.html'));
});

app.get('/views/yard-operations.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'yard-operations.html'));
});

app.get('/views/cargo-gate.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'cargo-gate.html'));
});

app.get('/views/tech-safety.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'tech-safety.html'));
});

app.get('/views/wms-oms.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'wms-oms.html'));
});

app.get('/views/it-cctv.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'it-cctv.html'));
});

app.get('/views/cs-relations.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'cs-relations.html'));
});

app.get('/views/dispute-resolution.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'dispute-resolution.html'));
});

app.get('/views/sourcing-support.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'sourcing-support.html'));
});

app.get('/views/document-management.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'document-management.html'));
});

app.get('/views/customs-system-data.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'customs-system-data.html'));
});

app.get('/views/document-handlers.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'document-handlers.html'));
});

app.get('/views/bwh-inout.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'bwh-inout.html'));
});

app.get('/views/duty-unpaid-inventory.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'duty-unpaid-inventory.html'));
});

app.get('/views/customs-permit-control.html', (req, res) => {
    res.sendFile(path.join(__dirname, 'views', 'customs-permit-control.html'));
});

// ==========================================
// API Routes: Bonded Warehouse (BWH In/Out)
// ==========================================
app.get('/api/bwh-records', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM bonded_warehouse_records ORDER BY record_date DESC, id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching BWH records:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/bwh-records', async (req, res) => {
    const { container_number, vehicle_vin, cargo_name, owner_name, movement_type, record_date, days_in_bonded, customs_status, duty_paid_date } = req.body;
    try {
        const formattedDate = record_date ? new Date(record_date) : new Date();
        const isPaid = isDutyPaidStatusText(customs_status);
        const resolvedPaidDate = isPaid ? (duty_paid_date || new Date().toISOString().split('T')[0]) : null;

        const query = `
            INSERT INTO bonded_warehouse_records (container_number, vehicle_vin, cargo_name, owner_name, movement_type, record_date, days_in_bonded, customs_status, duty_paid_date)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING *;
        `;
        const values = [
            container_number || 'N/A', 
            vehicle_vin || null,
            cargo_name, 
            owner_name, 
            movement_type, 
            formattedDate, 
            parseInt(days_in_bonded) || 0, 
            customs_status,
            resolvedPaidDate
        ];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving BWH record:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.delete('/api/bwh-records/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await client.query('DELETE FROM duty_unpaid_inventory WHERE bonded_record_id = $1', [id]);
            const result = await client.query('DELETE FROM bonded_warehouse_records WHERE id = $1 RETURNING *;', [id]);

            if (result.rows.length === 0) {
                await client.query('ROLLBACK');
                return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យ BWH នេះទេ' });
            }

            await client.query('COMMIT');
            res.json({ success: true, message: 'បានលុបទិន្នន័យដោយជោគជ័យ' });
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Error deleting BWH record:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.put('/api/bwh-records/:id', async (req, res) => {
    const { id } = req.params;
    const { container_number, vehicle_vin, cargo_name, owner_name, movement_type, record_date, days_in_bonded, customs_status, duty_paid_date } = req.body;
    
    try {
        const existingRes = await pool.query('SELECT duty_paid_date FROM bonded_warehouse_records WHERE id = $1', [id]);
        if (existingRes.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យ BWH នេះទេ។' });
        }

        const isPaid = isDutyPaidStatusText(customs_status);
        const existingPaidDate = existingRes.rows[0].duty_paid_date;
        const resolvedPaidDate = isPaid
            ? (duty_paid_date || existingPaidDate || new Date().toISOString().split('T')[0])
            : null;

        const query = `
            UPDATE bonded_warehouse_records 
            SET container_number = $1, vehicle_vin = $2, cargo_name = $3, owner_name = $4, movement_type = $5, record_date = $6, days_in_bonded = $7, customs_status = $8, duty_paid_date = $9
            WHERE id = $10 RETURNING *;
        `;
        const values = [container_number || 'N/A', vehicle_vin || null, cargo_name, owner_name, movement_type, record_date, days_in_bonded, customs_status, resolvedPaidDate, id];
        const result = await pool.query(query, values);

        if (isPaid) {
            await pool.query('DELETE FROM duty_unpaid_inventory WHERE bonded_record_id = $1', [id]);
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating BWH record:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

app.put('/api/bwh-records/:id/duty-status', async (req, res) => {
    const { id } = req.params;
    const { duty_status } = req.body;
    
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const isPaid = isDutyPaidStatusText(duty_status);
            await client.query(
                `UPDATE bonded_warehouse_records 
                 SET customs_status = $1,
                     duty_paid_date = CASE WHEN $2 THEN COALESCE(duty_paid_date, CURRENT_DATE) ELSE NULL END
                 WHERE id = $3`,
                [duty_status, isPaid, id]
            );

            if (isPaid) {
                await client.query('DELETE FROM duty_unpaid_inventory WHERE bonded_record_id = $1', [id]);
            }

            await client.query('COMMIT');
            res.json({ success: true, message: 'បានអាប់ដេតស្ថានភាព និងលុបចេញពីស្តុកមិនទាន់បង់ពន្ធដោយជោគជ័យ!' });
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        console.error('Error updating duty status:', err);
        res.status(500).json({ success: false, error: err.message });
    }
});

// ==========================================
// API Routes: Duty-Unpaid Inventory
// ==========================================
app.get('/api/duty-unpaid-inventory', async (req, res) => {
    try {
        const query = `
            SELECT dui.*, bwr.movement_type, bwr.customs_status as bwh_status 
            FROM duty_unpaid_inventory dui
            LEFT JOIN bonded_warehouse_records bwr ON dui.bonded_record_id = bwr.id
            ORDER BY dui.id DESC;
        `;
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching duty-unpaid inventory:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/duty-unpaid-inventory', async (req, res) => {
    const { container_number, vehicle_vin, cargo_name, owner_name, bonded_record_id, entry_date, quantity, unit, tax_status, warehouse_location } = req.body;
    try {
        const query = `
            INSERT INTO duty_unpaid_inventory (container_number, vehicle_vin, cargo_name, owner_name, bonded_record_id, entry_date, quantity, unit, tax_status, warehouse_location)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *;
        `;
        const values = [
            container_number || 'N/A', 
            vehicle_vin || null,
            cargo_name, 
            owner_name, 
            bonded_record_id || null, 
            entry_date, 
            parseInt(quantity) || 0, 
            unit || 'Pallets', 
            tax_status || 'Pending Duty Payment', 
            warehouse_location
        ];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving duty-unpaid inventory:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/duty-unpaid-inventory/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM duty_unpaid_inventory WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting duty-unpaid inventory:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Document Handlers
// ==========================================
app.get('/api/document-handlers', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM document_handlers ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching document handlers:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/document-handlers', async (req, res) => {
    const { handler_name, handler_code, handler_role, assigned_doc_ref, assignment_date, handler_status, remarks } = req.body;
    try {
        const query = `
            INSERT INTO document_handlers (handler_name, handler_code, handler_role, assigned_doc_ref, assignment_date, handler_status, remarks)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const values = [handler_name, handler_code, handler_role, assigned_doc_ref, assignment_date, handler_status || 'Active', remarks];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving document handler:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/document-handlers/:id', async (req, res) => {
    const { id } = req.params;
    const { handler_name, handler_code, handler_role, assigned_doc_ref, assignment_date, handler_status, remarks } = req.body;
    try {
        const query = `
            UPDATE document_handlers 
            SET handler_name = $1, handler_code = $2, handler_role = $3, assigned_doc_ref = $4, assignment_date = $5, handler_status = $6, remarks = $7
            WHERE id = $8 RETURNING *;
        `;
        const values = [handler_name, handler_code, handler_role, assigned_doc_ref, assignment_date, handler_status, remarks, id];
        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating document handler:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/document-handlers/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM document_handlers WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting document handler:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Customs System Data (Base64 Storage - Supports Manifest PDF)
// ==========================================
app.get('/api/customs-system-data', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, sys_code, company_name, transaction_type, entry_date, system_status, operator_name, reference_number, customs_office, remarks, has_pdf, has_manifest_pdf, created_at FROM customs_system_data ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching customs system data:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/customs-system-data', upload.fields([
    { name: 'pdf_file', maxCount: 1 },
    { name: 'manifest_pdf_file', maxCount: 1 }
]), async (req, res) => {
    const { sys_code, company_name, transaction_type, entry_date, system_status, operator_name, reference_number, customs_office, remarks } = req.body;
    
    let pdf_data = null;
    let has_pdf = false;
    if (req.files && req.files.pdf_file) {
        pdf_data = `data:application/pdf;base64,${req.files.pdf_file[0].buffer.toString('base64')}`;
        has_pdf = true;
    }

    let manifest_pdf_data = null;
    let has_manifest_pdf = false;
    if (req.files && req.files.manifest_pdf_file) {
        manifest_pdf_data = `data:application/pdf;base64,${req.files.manifest_pdf_file[0].buffer.toString('base64')}`;
        has_manifest_pdf = true;
    }

    try {
        const query = `
            INSERT INTO customs_system_data (sys_code, company_name, transaction_type, entry_date, system_status, operator_name, reference_number, customs_office, remarks, pdf_data, has_pdf, manifest_pdf_data, has_manifest_pdf)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *;
        `;
        const values = [sys_code, company_name, transaction_type, entry_date, system_status || 'Pending', operator_name, reference_number, customs_office, remarks, pdf_data, has_pdf, manifest_pdf_data, has_manifest_pdf];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving customs system data:', err);
        res.status(500).json({ success: false, error: 'Server error (លេខកូដប្រព័ន្ធអាចមានរួចហើយ)' });
    }
});

app.put('/api/customs-system-data/:id', upload.fields([
    { name: 'pdf_file', maxCount: 1 },
    { name: 'manifest_pdf_file', maxCount: 1 }
]), async (req, res) => {
    const { id } = req.params;
    const { sys_code, company_name, transaction_type, entry_date, system_status, operator_name, reference_number, customs_office, remarks } = req.body;
    
    try {
        let updateFields = [
            'sys_code = $1', 'company_name = $2', 'transaction_type = $3', 'entry_date = $4', 
            'system_status = $5', 'operator_name = $6', 'reference_number = $7', 'customs_office = $8', 'remarks = $9'
        ];
        let values = [sys_code, company_name, transaction_type, entry_date, system_status, operator_name, reference_number, customs_office, remarks];
        let idx = 10;

        if (req.files && req.files.pdf_file) {
            const pdf_data = `data:application/pdf;base64,${req.files.pdf_file[0].buffer.toString('base64')}`;
            updateFields.push(`pdf_data = $${idx++}`);
            updateFields.push(`has_pdf = $${idx++}`);
            values.push(pdf_data, true);
        }

        if (req.files && req.files.manifest_pdf_file) {
            const manifest_pdf_data = `data:application/pdf;base64,${req.files.manifest_pdf_file[0].buffer.toString('base64')}`;
            updateFields.push(`manifest_pdf_data = $${idx++}`);
            updateFields.push(`has_manifest_pdf = $${idx++}`);
            values.push(manifest_pdf_data, true);
        }

        values.push(id);
        const query = `UPDATE customs_system_data SET ${updateFields.join(', ')} WHERE id = $${idx} RETURNING *;`;

        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating customs system data:', err);
        res.status(500).json({ success: false, error: 'Server error' });
    }
});

app.delete('/api/customs-system-data/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM customs_system_data WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting customs system data:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Customs Documents (Base64 Storage - Supports DO PDF)
// ==========================================
app.get('/api/customs-documents', async (req, res) => {
    try {
        const result = await pool.query('SELECT id, document_number, company_name, document_type, document_date, status, officer_name, reference_no, notes, has_pdf, has_do_pdf, created_at FROM customs_documents ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching customs documents:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Route: មើល ឬទាញយកឯកសារ PDF របស់ Customs Documents ពី Database
// ==========================================
app.get('/api/customs-documents/:id/pdf', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT pdf_data FROM customs_documents WHERE id = $1', [id]);
        if (result.rows.length === 0 || !result.rows[0].pdf_data) {
            return res.status(404).send('រកមិនឃើញឯកសារ PDF សម្រាប់ទិន្នន័យនេះទេ');
        }

        const base64Str = result.rows[0].pdf_data;
        const base64Data = base64Str.split(';base64,').pop();
        const buffer = Buffer.from(base64Data, 'base64');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="document.pdf"');
        res.send(buffer);
    } catch (err) {
        console.error('Error serving PDF:', err);
        res.status(500).send('Server error');
    }
});

// ==========================================
// API Route: មើល ឬទាញយកឯកសារ DO PDF របស់ Customs Documents ពី Database
// ==========================================
app.get('/api/customs-documents/:id/do-pdf', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT do_pdf_data FROM customs_documents WHERE id = $1', [id]);
        if (result.rows.length === 0 || !result.rows[0].do_pdf_data) {
            return res.status(404).send('រកមិនឃើញឯកសារ DO PDF សម្រាប់ទិន្នន័យនេះទេ');
        }

        const base64Str = result.rows[0].do_pdf_data;
        const base64Data = base64Str.split(';base64,').pop();
        const buffer = Buffer.from(base64Data, 'base64');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="DO-document.pdf"');
        res.send(buffer);
    } catch (err) {
        console.error('Error serving DO PDF:', err);
        res.status(500).send('Server error');
    }
});

// ==========================================
// API Route: មើល ឬទាញយកឯកសារ PDF របស់ Customs System Data ពី Database
// ==========================================
app.get('/api/customs-system-data/:id/pdf', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT pdf_data FROM customs_system_data WHERE id = $1', [id]);
        if (result.rows.length === 0 || !result.rows[0].pdf_data) {
            return res.status(404).send('រកមិនឃើញឯកសារ PDF សម្រាប់ទិន្នន័យនេះទេ');
        }

        const base64Str = result.rows[0].pdf_data;
        const base64Data = base64Str.split(';base64,').pop();
        const buffer = Buffer.from(base64Data, 'base64');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="system-document.pdf"');
        res.send(buffer);
    } catch (err) {
        console.error('Error serving PDF:', err);
        res.status(500).send('Server error');
    }
});

// ==========================================
// API Route: មើល ឬទាញយកឯកសារ Manifest PDF របស់ Customs System Data ពី Database
// ==========================================
app.get('/api/customs-system-data/:id/manifest-pdf', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('SELECT manifest_pdf_data FROM customs_system_data WHERE id = $1', [id]);
        if (result.rows.length === 0 || !result.rows[0].manifest_pdf_data) {
            return res.status(404).send('រកមិនឃើញឯកសារ Manifest PDF សម្រាប់ទិន្នន័យនេះទេ');
        }

        const base64Str = result.rows[0].manifest_pdf_data;
        const base64Data = base64Str.split(';base64,').pop();
        const buffer = Buffer.from(base64Data, 'base64');

        res.setHeader('Content-Type', 'application/pdf');
        res.setHeader('Content-Disposition', 'inline; filename="Manifest-document.pdf"');
        res.send(buffer);
    } catch (err) {
        console.error('Error serving Manifest PDF:', err);
        res.status(500).send('Server error');
    }
});

// 🌟 POST Customs Document ជាមួយ Duplicate Check និង Upload DO PDF
app.post('/api/customs-documents', upload.fields([
    { name: 'pdf_file', maxCount: 1 },
    { name: 'do_pdf_file', maxCount: 1 }
]), async (req, res) => {
    const { document_number, company_name, document_type, document_date, status, officer_name, reference_no, notes } = req.body;
    
    try {
        const trimmedDocNum = document_number ? document_number.trim() : '';
        if (trimmedDocNum !== '') {
            const checkDup = await pool.query(
                'SELECT id FROM customs_documents WHERE LOWER(TRIM(document_number)) = LOWER($1)',
                [trimmedDocNum]
            );
            if (checkDup.rows.length > 0) {
                return res.status(400).json({ success: false, error: `លេខឯកសារ / លេខប្រកាស "${trimmedDocNum}" នេះមានរួចហើយក្នុងប្រព័ន្ធ!` });
            }
        }

        let pdf_data = null;
        let has_pdf = false;
        if (req.files && req.files.pdf_file) {
            pdf_data = `data:application/pdf;base64,${req.files.pdf_file[0].buffer.toString('base64')}`;
            has_pdf = true;
        }

        let do_pdf_data = null;
        let has_do_pdf = false;
        if (req.files && req.files.do_pdf_file) {
            do_pdf_data = `data:application/pdf;base64,${req.files.do_pdf_file[0].buffer.toString('base64')}`;
            has_do_pdf = true;
        }

        const query = `
            INSERT INTO customs_documents (document_number, company_name, document_type, document_date, status, officer_name, reference_no, notes, pdf_data, has_pdf, do_pdf_data, has_do_pdf)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING *;
        `;
        const values = [trimmedDocNum || null, company_name, document_type, document_date, status || 'Pending', officer_name, reference_no, notes, pdf_data, has_pdf, do_pdf_data, has_do_pdf];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving customs document:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

// 🌟 PUT Customs Document ជាមួយ Duplicate Check និង Upload DO PDF
app.put('/api/customs-documents/:id', upload.fields([
    { name: 'pdf_file', maxCount: 1 },
    { name: 'do_pdf_file', maxCount: 1 }
]), async (req, res) => {
    const { id } = req.params;
    const { document_number, company_name, document_type, document_date, status, officer_name, reference_no, notes } = req.body;
    
    try {
        const trimmedDocNum = document_number ? document_number.trim() : '';
        if (trimmedDocNum !== '') {
            const checkDup = await pool.query(
                'SELECT id FROM customs_documents WHERE LOWER(TRIM(document_number)) = LOWER($1) AND id != $2',
                [trimmedDocNum, id]
            );
            if (checkDup.rows.length > 0) {
                return res.status(400).json({ success: false, error: `លេខឯកសារ / លេខប្រកាស "${trimmedDocNum}" នេះត្រូវបានប្រើប្រាស់ដោយឯកសារផ្សេងរួចហើយ!` });
            }
        }

        let updateFields = [
            'document_number = $1', 'company_name = $2', 'document_type = $3', 'document_date = $4', 
            'status = $5', 'officer_name = $6', 'reference_no = $7', 'notes = $8'
        ];
        let values = [trimmedDocNum || null, company_name, document_type, document_date, status, officer_name, reference_no, notes];
        let idx = 9;

        if (req.files && req.files.pdf_file) {
            const pdf_data = `data:application/pdf;base64,${req.files.pdf_file[0].buffer.toString('base64')}`;
            updateFields.push(`pdf_data = $${idx++}`);
            updateFields.push(`has_pdf = $${idx++}`);
            values.push(pdf_data, true);
        }

        if (req.files && req.files.do_pdf_file) {
            const do_pdf_data = `data:application/pdf;base64,${req.files.do_pdf_file[0].buffer.toString('base64')}`;
            updateFields.push(`do_pdf_data = $${idx++}`);
            updateFields.push(`has_do_pdf = $${idx++}`);
            values.push(do_pdf_data, true);
        }

        values.push(id);
        const query = `UPDATE customs_documents SET ${updateFields.join(', ')} WHERE id = $${idx} RETURNING *;`;

        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating customs document:', err);
        res.status(500).json({ success: false, error: 'Server error: ' + err.message });
    }
});

app.delete('/api/customs-documents/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM customs_documents WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting customs document:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Sourcing Support
// ==========================================
app.get('/api/sourcing-support', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM sourcing_support ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching sourcing support records:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/sourcing-support', async (req, res) => {
    const { request_title, requester_name, category, priority_level, request_date, status, description } = req.body;
    try {
        const query = `
            INSERT INTO sourcing_support (request_title, requester_name, category, priority_level, request_date, status, description)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const values = [request_title, requester_name, category, priority_level || 'Medium', request_date, status || 'Pending', description];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving sourcing support record:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/sourcing-support/:id', async (req, res) => {
    const { id } = req.params;
    const { request_title, requester_name, category, priority_level, request_date, status, description } = req.body;
    try {
        const query = `
            UPDATE sourcing_support 
            SET request_title = $1, requester_name = $2, category = $3, priority_level = $4, request_date = $5, status = $6, description = $7
            WHERE id = $8 RETURNING *;
        `;
        const values = [request_title, requester_name, category, priority_level, request_date, status, description, id];
        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating sourcing support record:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/sourcing-support/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM sourcing_support WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting sourcing support record:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Dispute Resolutions
// ==========================================
app.get('/api/dispute-resolutions', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM dispute_resolutions ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching dispute resolutions:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/dispute-resolutions', async (req, res) => {
    const { complainant_name, phone, dispute_type, severity_level, dispute_date, status, description } = req.body;
    try {
        const query = `
            INSERT INTO dispute_resolutions (complainant_name, phone, dispute_type, severity_level, dispute_date, status, description)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const values = [complainant_name, phone, dispute_type, severity_level || 'Medium', dispute_date, status || 'Pending', description];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving dispute resolution:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/dispute-resolutions/:id', async (req, res) => {
    const { id } = req.params;
    const { complainant_name, phone, dispute_type, severity_level, dispute_date, status, description } = req.body;
    try {
        const query = `
            UPDATE dispute_resolutions 
            SET complainant_name = $1, phone = $2, dispute_type = $3, severity_level = $4, dispute_date = $5, status = $6, description = $7
            WHERE id = $8 RETURNING *;
        `;
        const values = [complainant_name, phone, dispute_type, severity_level, dispute_date, status, description, id];
        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating dispute resolution:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/dispute-resolutions/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM dispute_resolutions WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting dispute resolution:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Customer Relations
// ==========================================
app.get('/api/customer-relations', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM customer_relations ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching customer relations:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/customer-relations', async (req, res) => {
    const { customer_name, phone, contact_type, contact_date, status, description } = req.body;
    try {
        const query = `
            INSERT INTO customer_relations (customer_name, phone, contact_type, contact_date, status, description)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING *;
        `;
        const values = [customer_name, phone, contact_type, contact_date, status || 'Pending', description];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving customer relation:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/customer-relations/:id', async (req, res) => {
    const { id } = req.params;
    const { customer_name, phone, contact_type, contact_date, status, description } = req.body;
    try {
        const query = `
            UPDATE customer_relations 
            SET customer_name = $1, phone = $2, contact_type = $3, contact_date = $4, status = $5, description = $6
            WHERE id = $7 RETURNING *;
        `;
        const values = [customer_name, phone, contact_type, contact_date, status, description, id];
        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating customer relation:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/customer-relations/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM customer_relations WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting customer relation:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Job Vacancies
// ==========================================
app.get('/api/jobs', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM job_vacancies ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching jobs:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/jobs', async (req, res) => {
    const { title, dept, qty, status } = req.body;
    try {
        const query = `
            INSERT INTO job_vacancies (title, dept, qty, status)
            VALUES ($1, $2, $3, $4) RETURNING *;
        `;
        const values = [title, dept, parseInt(qty) || 1, status || 'កំពុងស្វែងរក'];
        const result = await pool.query(query, values);
        res.json({ success: true, message: 'បានរក្សាទុកតំណែងការងារដោយជោគជ័យ!', data: result.rows[0] });
    } catch (err) {
        console.error('Error saving job vacancy:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: IT CCTV & Network
// ==========================================
app.get('/api/it-cctv', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM it_cctv_networks ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching IT CCTV/Network:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/it-cctv', async (req, res) => {
    const { category, name, type, location, ip_address, status } = req.body;
    try {
        const query = `
            INSERT INTO it_cctv_networks (category, name, type, location, ip_address, status)
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING *;
        `;
        const values = [category, name, type || null, location, ip_address, status || 'Online'];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving IT CCTV/Network:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/it-cctv/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM it_cctv_networks WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting IT CCTV/Network:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: Employees
// ==========================================
app.get('/api/employees', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM employees ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យបុគ្គលិកបានទេ' });
    }
});

app.post('/api/employees', async (req, res) => {
    const { employee_code, full_name, department, position } = req.body;
    try {
        const query = `
            INSERT INTO employees (employee_code, full_name, department, position) 
            VALUES ($1, $2, $3, $4) RETURNING *;
        `;
        const result = await pool.query(query, [employee_code, full_name, department, position]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុស៖ លេខកូដបុគ្គលិកអាចមានរួចហើយ ឬទិន្នន័យមិនត្រឹមត្រូវ' });
    }
});

// ==========================================
// API Routes: Attendance Logs
// ==========================================
app.get('/api/attendance/logs', async (req, res) => {
    const { from, to, search } = req.query;
    try {
        let query = `
            SELECT a.id, a.employee_code, e.full_name, e.department, a.work_date, a.check_in_time, a.check_out_time
            FROM attendance_logs a
            JOIN employees e ON a.employee_code = e.employee_code
            WHERE 1=1
        `;
        let params = [];
        let paramIndex = 1;

        if (from && to) {
            query += ` AND a.work_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (search) {
            query += ` AND (e.full_name ILIKE $${paramIndex} OR a.employee_code ILIKE $${paramIndex})`;
            params.push(`%${search}%`);
            paramIndex += 1;
        }

        query += ` ORDER BY a.work_date DESC, a.check_in_time DESC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកប្រវត្តិកត់ត្រាវត្តមានបានទេ' });
    }
});

// ==========================================
// API Routes: Inventory
// ==========================================
app.get('/api/inventory', async (req, res) => {
    const { search, category } = req.query;
    try {
        let query = `SELECT * FROM inventory_items WHERE 1=1`;
        let params = [];
        let paramIndex = 1;

        if (search) {
            query += ` AND (item_code ILIKE $${paramIndex} OR item_name ILIKE $${paramIndex} OR holder_or_location ILIKE $${paramIndex})`;
            params.push(`%${search}%`);
            paramIndex += 1;
        }

        if (category) {
            query += ` AND category = $${paramIndex}`;
            params.push(category);
            paramIndex += 1;
        }

        query += ` ORDER BY id DESC`;

        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកបញ្ជីសារពើភណ្ឌបានទេ' });
    }
});

app.post('/api/inventory', async (req, res) => {
    const { item_code, item_name, category, quantity, unit, status, holder_or_location } = req.body;
    try {
        const query = `
            INSERT INTO inventory_items (item_code, item_name, category, quantity, unit, status, holder_or_location) 
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const result = await pool.query(query, [item_code, item_name, category, parseInt(quantity) || 0, unit, status || 'Available', holder_or_location]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុស៖ លេខកូដសម្ភារៈអាចមានរួចហើយ' });
    }
});

app.put('/api/inventory/:id', async (req, res) => {
    const { id } = req.params;
    const { item_code, item_name, category, quantity, unit, status, holder_or_location } = req.body;
    try {
        const query = `
            UPDATE inventory_items 
            SET item_code = $1, item_name = $2, category = $3, quantity = $4, unit = $5, status = $6, holder_or_location = $7
            WHERE id = $8 
            RETURNING *;
        `;
        const values = [item_code, item_name, category, parseInt(quantity) || 0, unit, status || 'Available', holder_or_location, id];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យសម្ភារៈនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating inventory:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យសម្ភារៈ' });
    }
});

// ==========================================
// API Routes: Payroll
// ==========================================
app.get('/api/payroll/calculate/:employee_code/:pay_month', async (req, res) => {
    const { employee_code, pay_month } = req.params;
    try {
        const empResult = await pool.query('SELECT * FROM employees WHERE employee_code = $1', [employee_code]);
        if (empResult.rows.length === 0) {
            return res.status(404).json({ error: 'រកមិនឃើញកូដបុគ្គលិកនេះទេ' });
        }
        const employee = empResult.rows[0];

        const [year, month] = pay_month.split('-').map(Number);
        const standardWorkingDays = new Date(year, month, 0).getDate(); 

        const attendanceResult = await pool.query(`
            SELECT COUNT(DISTINCT work_date) as present_days 
            FROM attendance_logs 
            WHERE employee_code = $1 AND TO_CHAR(work_date, 'YYYY-MM') = $2
        `, [employee_code, pay_month]);

        const presentDays = parseInt(attendanceResult.rows[0].present_days) || 0;
        let absentDays = standardWorkingDays - presentDays;
        if (absentDays < 0) absentDays = 0;

        res.json({
            employee_code: employee.employee_code,
            full_name: employee.full_name,
            total_days_in_month: standardWorkingDays,
            present_days: presentDays,
            absent_days: absentDays
        });
    } catch (err) {
        console.error('Error calculating absence:', err);
        res.status(500).json({ error: 'មានបញ្ហាក្នុងការគណនាវត្តមាន' });
    }
});

app.get('/api/payroll', async (req, res) => {
    try {
        const result = await pool.query("SELECT * FROM payroll_records ORDER BY id DESC");
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យប្រាក់បៀវត្សរ៍បានទេ' });
    }
});

app.post('/api/payroll', async (req, res) => {
    const { branch, employee_code, full_name, base_salary, allowance, ot_amount, deduction, previous_debt, new_debt, pay_month, note, present_days, absent_days } = req.body;
    try {
        const bSalary = parseFloat(base_salary) || 0;
        const allow = parseFloat(allowance) || 0;
        const ot = parseFloat(ot_amount) || 0;
        const deduct = parseFloat(deduction) || 0; 
        const pDebt = parseFloat(previous_debt) || 0;
        const nDebt = parseFloat(new_debt) || 0;
        
        const net_salary = (bSalary + allow + ot) - deduct;

        const query = `
            INSERT INTO payroll_records (branch, employee_code, full_name, base_salary, allowance, ot_amount, deduction, previous_debt, new_debt, net_salary, pay_month, note, present_days, absent_days) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING *;
        `;
        const result = await pool.query(query, [
            branch || 'ANT DRY PORT', employee_code, full_name, bSalary, allow, ot, deduct, pDebt, nDebt, net_salary, pay_month, note || null, parseInt(present_days) || 26, parseInt(absent_days) || 0
        ]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving payroll:', err);
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាប្រាក់បៀវត្សរ៍' });
    }
});

app.put('/api/payroll/:id', async (req, res) => {
    const { id } = req.params;
    const { branch, employee_code, full_name, base_salary, allowance, ot_amount, deduction, previous_debt, new_debt, pay_month, note, present_days, absent_days } = req.body;
    try {
        const bSalary = parseFloat(base_salary) || 0;
        const allow = parseFloat(allowance) || 0;
        const ot = parseFloat(ot_amount) || 0;
        const deduct = parseFloat(deduction) || 0; 
        const pDebt = parseFloat(previous_debt) || 0;
        const nDebt = parseFloat(new_debt) || 0;
        
        const net_salary = (bSalary + allow + ot) - deduct;

        const query = `
            UPDATE payroll_records 
            SET branch = $1, employee_code = $2, full_name = $3, base_salary = $4, allowance = $5, 
                ot_amount = $6, deduction = $7, previous_debt = $8, new_debt = $9, net_salary = $10, 
                pay_month = $11, note = $12, present_days = $13, absent_days = $14
            WHERE id = $15 
            RETURNING *;
        `;
        const values = [
            branch || 'ANT DRY PORT', employee_code, full_name, bSalary, allow, ot, deduct, pDebt, nDebt, net_salary, pay_month, note || null, parseInt(present_days) || 26, parseInt(absent_days) || 0, id
        ];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យប្រាក់បៀវត្សរ៍នេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating payroll:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យប្រាក់បៀវត្សរ៍' });
    }
});

// ==========================================
// API Routes: Revenues
// ==========================================
app.get('/api/revenues', async (req, res) => {
    const { from, to } = req.query;
    try {
        let query = 'SELECT * FROM revenues WHERE 1=1';
        let params = [];
        
        if (from && to) {
            query += ' AND revenue_date BETWEEN $1 AND $2';
            params.push(from, to);
        }
        
        query += ' ORDER BY revenue_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យប្រាក់ចំណូលបានទេ' });
    }
});

app.post('/api/revenues', async (req, res) => {
    const { revenue_date, category, description, amount, received_by } = req.body;
    try {
        const query = `
            INSERT INTO revenues (revenue_date, category, description, amount, received_by) 
            VALUES ($1, $2, $3, $4, $5) RETURNING *;
        `;
        const result = await pool.query(query, [revenue_date, category, description, parseFloat(amount) || 0, received_by]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាប្រាក់ចំណូល' });
    }
});

// ==========================================
// API Routes: Accounts Receivable
// ==========================================
app.get('/api/receivables', async (req, res) => {
    const { from, to } = req.query;
    try {
        let query = 'SELECT * FROM accounts_receivable WHERE 1=1';
        let params = [];
        
        if (from && to) {
            query += ' AND invoice_date BETWEEN $1 AND $2';
            params.push(from, to);
        }
        
        query += ' ORDER BY invoice_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យគណនេយ្យទទួលបានទេ' });
    }
});

app.post('/api/receivables', async (req, res) => {
    const { customer_name, invoice_date, due_date, amount, status, description } = req.body;
    try {
        const query = `
            INSERT INTO accounts_receivable (customer_name, invoice_date, due_date, amount, status, description) 
            VALUES ($1, $2, $3, $4, $5, $6) RETURNING *;
        `;
        const result = await pool.query(query, [customer_name, invoice_date, due_date, parseFloat(amount) || 0, status || 'Pending', description]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាគណនេយ្យទទួល' });
    }
});

// ==========================================
// API Routes: Expenses
// ==========================================
app.get('/api/expenses', async (req, res) => {
    const { from, to } = req.query;
    try {
        let query = 'SELECT * FROM expenses WHERE 1=1';
        let params = [];
        
        if (from && to) {
            query += ' AND expense_date BETWEEN $1 AND $2';
            params.push(from, to);
        }
        
        query += ' ORDER BY expense_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យចំណាយបានទេ' });
    }
});

app.post('/api/expenses', async (req, res) => {
    const { expense_date, category, description, amount, paid_to } = req.body;
    try {
        const query = `
            INSERT INTO expenses (expense_date, category, description, amount, paid_to) 
            VALUES ($1, $2, $3, $4, $5) RETURNING *;
        `;
        const result = await pool.query(query, [expense_date, category, description, parseFloat(amount) || 0, paid_to]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាចំណាយ' });
    }
});

// ==========================================
// API Routes: Financial Summary
// ==========================================
app.get('/api/financial/summary', async (req, res) => {
    const { from, to } = req.query;
    try {
        let revQuery = 'SELECT SUM(amount) as total_revenue FROM revenues WHERE 1=1';
        let expQuery = 'SELECT SUM(amount) as total_expense FROM expenses WHERE 1=1';
        let recQuery = `
            SELECT 
                SUM(amount) as total_receivable, 
                SUM(CASE WHEN status = 'Paid' THEN amount ELSE 0 END) as total_paid, 
                SUM(CASE WHEN status = 'Pending' THEN amount ELSE 0 END) as total_pending 
            FROM accounts_receivable 
            WHERE 1=1
        `;
        let params = [];

        if (from && to) {
            revQuery += ' AND revenue_date BETWEEN $1 AND $2';
            expQuery += ' AND expense_date BETWEEN $1 AND $2';
            recQuery += ' AND invoice_date BETWEEN $1 AND $2';
            params.push(from, to);
        }

        const revResult = await pool.query(revQuery, params);
        const expResult = await pool.query(expQuery, params);
        const recResult = await pool.query(recQuery, params);

        const totalRevenue = parseFloat(revResult.rows[0].total_revenue) || 0;
        const totalExpense = parseFloat(expResult.rows[0].total_expense) || 0;

        res.json({
            total_revenue: totalRevenue,
            total_expense: totalExpense,
            net_profit: totalRevenue - totalExpense,
            total_receivable: parseFloat(recResult.rows[0].total_receivable) || 0,
            total_paid: parseFloat(recResult.rows[0].total_paid) || 0,
            total_pending: parseFloat(recResult.rows[0].total_pending) || 0
        });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យរបាយការណ៍ហិរញ្ញវត្ថុបានទេ' });
    }
});

// ==========================================
// API Routes: Fleet Vehicles
// ==========================================
app.get('/api/fleet/vehicles', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM fleet_vehicles ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកបញ្ជីរថយន្តបានទេ' });
    }
});

app.post('/api/fleet/vehicles', async (req, res) => {
    const { vehicle_code, model, plate_number, capacity, status } = req.body;
    try {
        const query = `
            INSERT INTO fleet_vehicles (vehicle_code, model, plate_number, capacity, status) 
            VALUES ($1, $2, $3, $4, $5) RETURNING *;
        `;
        const result = await pool.query(query, [vehicle_code, model, plate_number, capacity, status || 'Available']);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុស៖ លេខកូដរថយន្ត ឬស្លាកលេខអាចមានរួចហើយ' });
    }
});

// ==========================================
// API Routes: Drivers
// ==========================================
app.get('/api/fleet/drivers', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM drivers ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកបញ្ជីអ្នកបើកបរបានទេ' });
    }
});

app.post('/api/fleet/drivers', async (req, res) => {
    const { driver_code, full_name, phone, license_number, status } = req.body;
    try {
        const query = `
            INSERT INTO drivers (driver_code, full_name, phone, license_number, status) 
            VALUES ($1, $2, $3, $4, $5) RETURNING *;
        `;
        const result = await pool.query(query, [driver_code, full_name, phone, license_number, status || 'Available']);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុស៖ លេខកូដ ឬលេខប័ណ្ណបើកបរអាចមានរួចហើយ' });
    }
});

// ==========================================
// API Routes: Transport Dispatches
// ==========================================
app.get('/api/fleet/dispatches', async (req, res) => {
    const { from, to, search } = req.query;
    try {
        let query = 'SELECT * FROM transport_dispatches WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND dispatch_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (search) {
            query += ` AND (vehicle_code ILIKE $${paramIndex} OR driver_name ILIKE $${paramIndex} OR dispatch_code ILIKE $${paramIndex})`;
            params.push(`%${search}%`);
            paramIndex += 1;
        }
        
        query += ' ORDER BY dispatch_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យការដឹកជញ្ជូនបានទេ' });
    }
});

app.post('/api/fleet/dispatches', async (req, res) => {
    const { dispatch_code, vehicle_code, driver_name, destination, dispatch_date, status, notes } = req.body;
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const query = `
                INSERT INTO transport_dispatches (dispatch_code, vehicle_code, driver_name, destination, dispatch_date, status, notes) 
                VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
            `;
            const result = await client.query(query, [dispatch_code, vehicle_code, driver_name, destination, dispatch_date, status || 'Dispatched', notes]);

            await client.query(`
                UPDATE fleet_vehicles SET status = 'On Mission' WHERE plate_number = $1
            `, [vehicle_code]);

            await client.query(`
                UPDATE drivers SET status = 'On Duty' WHERE full_name = $1
            `, [driver_name]);

            await client.query('COMMIT');
            res.status(201).json({ success: true, data: result.rows[0] });
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាការបញ្ជូនរថយន្តដឹកជញ្ជូន' });
    }
});

app.put('/api/fleet/dispatches/:id', async (req, res) => {
    const { id } = req.params;
    const { vehicle_code, driver_name, destination, notes, status } = req.body;
    try {
        const query = `
            UPDATE transport_dispatches 
            SET vehicle_code = $1, driver_name = $2, destination = $3, notes = $4, status = $5
            WHERE id = $6 
            RETURNING *;
        `;
        const result = await pool.query(query, [vehicle_code, driver_name, destination, notes, status, id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យការដឹកជញ្ជូននេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating dispatch:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការដោះដូររថយន្ត និងអ្នកបើកបរ' });
    }
});

// ==========================================
// API Routes: Fuel Logs
// ==========================================
app.get('/api/fleet/fuel', async (req, res) => {
    const { from, to, vehicle_code } = req.query;
    try {
        let query = 'SELECT * FROM fuel_logs WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND log_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (vehicle_code) {
            query += ` AND vehicle_code = $${paramIndex}`;
            params.push(vehicle_code);
            paramIndex += 1;
        }
        
        query += ' ORDER BY log_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យប្រេងឥន្ធនៈបានទេ' });
    }
});

app.post('/api/fleet/fuel', async (req, res) => {
    const { vehicle_code, log_date, liters, cost_per_liter, current_mileage, filled_by } = req.body;
    try {
        const l = parseFloat(liters) || 0;
        const cpl = parseFloat(cost_per_liter) || 0;
        const total_cost = l * cpl;

        const query = `
            INSERT INTO fuel_logs (vehicle_code, log_date, liters, cost_per_liter, total_cost, current_mileage, filled_by) 
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const result = await pool.query(query, [vehicle_code, log_date, l, cpl, total_cost, parseInt(current_mileage) || 0, filled_by]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាទិន្នន័យប្រេងឥន្ធនៈ' });
    }
});

// ==========================================
// API Routes: Maintenance Logs
// ==========================================
app.get('/api/fleet/maintenance', async (req, res) => {
    const { from, to, vehicle_code } = req.query;
    try {
        let query = 'SELECT * FROM maintenance_logs WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND maintenance_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (vehicle_code) {
            query += ` AND vehicle_code = $${paramIndex}`;
            params.push(vehicle_code);
            paramIndex += 1;
        }
        
        query += ' ORDER BY maintenance_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យការថែទាំបានទេ' });
    }
});

app.post('/api/fleet/maintenance', async (req, res) => {
    const { vehicle_code, maintenance_date, service_type, description, cost, service_provider, status } = req.body;
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const query = `
                INSERT INTO maintenance_logs (vehicle_code, maintenance_date, service_type, description, cost, service_provider, status) 
                VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
            `;
            const mStatus = status || 'Completed';
            const result = await client.query(query, [
                vehicle_code, 
                maintenance_date, 
                service_type, 
                description, 
                parseFloat(cost) || 0, 
                service_provider, 
                mStatus
            ]);

            if (mStatus === 'In Progress') {
                await client.query(`
                    UPDATE fleet_vehicles SET status = 'In Maintenance' WHERE vehicle_code = $1
                `, [vehicle_code]);
            } else {
                await client.query(`
                    UPDATE fleet_vehicles SET status = 'Available' WHERE vehicle_code = $1
                `, [vehicle_code]);
            }

            await client.query('COMMIT');
            res.status(201).json({ success: true, data: result.rows[0] });
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាការថែទាំយានយន្ត' });
    }
});

// ==========================================
// API Routes: Transport Plans
// ==========================================
app.get('/api/fleet/transport-plans', async (req, res) => {
    const { from, to, vehicle_code } = req.query;
    try {
        let query = 'SELECT * FROM transport_plans WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND departure_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (vehicle_code) {
            query += ` AND vehicle_code = $${paramIndex}`;
            params.push(vehicle_code);
            paramIndex += 1;
        }
        
        query += ' ORDER BY departure_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យផែនការដឹកជញ្ជូនបានទេ' });
    }
});

app.post('/api/fleet/transport-plans', async (req, res) => {
    const { cargo_code, vehicle_code, origin, destination, departure_date, driver_name, notes } = req.body;
    try {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');

            const query = `
                INSERT INTO transport_plans (cargo_code, vehicle_code, origin, destination, departure_date, driver_name, notes, status) 
                VALUES ($1, $2, $3, $4, $5, $6, $7, 'Planned') RETURNING *;
            `;
            const result = await client.query(query, [
                cargo_code, 
                vehicle_code, 
                origin, 
                destination, 
                departure_date, 
                driver_name, 
                notes
            ]);

            await client.query(`
                UPDATE fleet_vehicles SET status = 'On Mission' WHERE vehicle_code = $1
            `, [vehicle_code]);

            await client.query('COMMIT');
            res.status(201).json({ success: true, data: result.rows[0] });
        } catch (err) {
            await client.query('ROLLBACK');
            throw err;
        } finally {
            client.release();
        }
    } catch (err) {
        res.status(500).json({ error: 'កំហុសក្នុងការបង្កើតផែនការដឹកជញ្ជូនទំនិញ' });
    }
});

app.put('/api/fleet/transport-plans/:id', async (req, res) => {
    const { id } = req.params;
    const { cargo_code, vehicle_code, origin, destination, departure_date, driver_name, notes, status } = req.body;
    try {
        const query = `
            UPDATE transport_plans 
            SET cargo_code = $1, vehicle_code = $2, origin = $3, destination = $4, departure_date = $5, driver_name = $6, notes = $7, status = $8
            WHERE id = $9 
            RETURNING *;
        `;
        const result = await pool.query(query, [cargo_code, vehicle_code, origin, destination, departure_date, driver_name, notes, status, id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យផែនការដឹកជញ្ជូននេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating transport plan:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែ/ដោះដូរផែនការដឹកជញ្ជូន' });
    }
});

// ==========================================
// API Routes: Damaged Containers
// ==========================================
app.get('/api/fleet/damaged-containers', async (req, res) => {
    const { from, to, severity_level, shipping_line } = req.query;
    try {
        let query = 'SELECT * FROM damaged_containers WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND inspection_date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (severity_level) {
            query += ` AND severity_level = $${paramIndex}`;
            params.push(severity_level);
            paramIndex += 1;
        }

        if (shipping_line) {
            query += ` AND shipping_line ILIKE $${paramIndex}`;
            params.push(`%${shipping_line}%`);
            paramIndex += 1;
        }
        
        query += ' ORDER BY inspection_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យកុងតឺន័រខូចបានទេ' });
    }
});

app.post('/api/fleet/damaged-containers', async (req, res) => {
    const { 
        container_number, container_size, container_type, shipping_line, 
        inspection_date, damage_location, severity_level, inspector_name, description, status 
    } = req.body;
    try {
        const query = `
            INSERT INTO damaged_containers 
            (container_number, container_size, container_type, shipping_line, inspection_date, damage_location, severity_level, inspector_name, description, status) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *;
        `;
        const result = await pool.query(query, [
            container_number, 
            container_size || "40'", 
            container_type || "DC", 
            shipping_line || null, 
            inspection_date, 
            damage_location, 
            severity_level, 
            inspector_name, 
            description, 
            status || 'Pending Repair'
        ]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាកុងតឺន័រខូច' });
    }
});

app.put('/api/fleet/damaged-containers/:id', async (req, res) => {
    const { id } = req.params;
    const { 
        container_number, container_size, container_type, shipping_line, 
        inspection_date, damage_location, severity_level, inspector_name, status, description 
    } = req.body;
    try {
        const query = `
            UPDATE damaged_containers 
            SET container_number = $1, container_size = $2, container_type = $3, shipping_line = $4, 
                inspection_date = $5, damage_location = $6, severity_level = $7, inspector_name = $8, status = $9, description = $10
            WHERE id = $11 
            RETURNING *;
        `;
        const values = [
            container_number, container_size, container_type, shipping_line, 
            inspection_date, damage_location, severity_level, inspector_name, status, description, id
        ];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យកុងតឺន័រខូចនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating damaged container:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែ/ដោះដូរទិន្នន័យ' });
    }
});

// ==========================================
// API Routes: Container Yard Locations
// ==========================================
app.get('/api/fleet/container-yard', async (req, res) => {
    const { block_code, status, shipping_line } = req.query;
    try {
        let query = 'SELECT * FROM container_yard_locations WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (block_code) {
            query += ` AND block_code = $${paramIndex}`;
            params.push(block_code);
            paramIndex += 1;
        }

        if (status) {
            query += ` AND status = $${paramIndex}`;
            params.push(status);
            paramIndex += 1;
        }

        if (shipping_line) {
            query += ` AND shipping_line ILIKE $${paramIndex}`;
            params.push(`%${shipping_line}%`);
            paramIndex += 1;
        }
        
        query += ' ORDER BY updated_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យទីតាំងកុងតឺន័របានទេ' });
    }
});

app.post('/api/fleet/container-yard', async (req, res) => {
    const { container_number, container_size, container_type, shipping_line, block_code, row_number, tier_number, status, updated_date, notes } = req.body;
    try {
        const query = `
            INSERT INTO container_yard_locations 
            (container_number, container_size, container_type, shipping_line, block_code, row_number, tier_number, status, updated_date, notes) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *;
        `;
        const result = await pool.query(query, [
            container_number, 
            container_size || "40'", 
            container_type || "DC", 
            shipping_line || null, 
            block_code, 
            parseInt(row_number) || 1, 
            parseInt(tier_number) || 1, 
            status || 'Stored', 
            updated_date, 
            notes
        ]);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error(err);
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាទីតាំងកុងតឺន័រ' });
    }
});

// API សម្រាប់កែប្រែ/ដោះដូរ (ដែលមានស្រាប់របស់អ្នក)
app.put('/api/fleet/container-yard/:id', async (req, res) => {
    const { id } = req.params;
    const { container_number, container_size, container_type, shipping_line, block_code, row_number, tier_number, status, updated_date, notes } = req.body;
    try {
        const query = `
            UPDATE container_yard_locations 
            SET container_number = $1, container_size = $2, container_type = $3, shipping_line = $4, 
                block_code = $5, row_number = $6, tier_number = $7, status = $8, updated_date = $9, notes = $10
            WHERE id = $11 
            RETURNING *;
        `;
        const values = [
            container_number, container_size, container_type, shipping_line, 
            block_code, parseInt(row_number) || 1, parseInt(tier_number) || 1, 
            status, updated_date, notes, id
        ];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យទីតាំងកុងតឺន័រនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating container yard location:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែ/ដោះដូរទិន្នន័យ' });
    }
});

// 🌟 API DELETE សម្រាប់លុបទិន្នន័យទីតាំងកុងតឺន័រ
app.delete('/api/fleet/container-yard/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const query = 'DELETE FROM container_yard_locations WHERE id = $1 RETURNING *;';
        const result = await pool.query(query, [id]);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យសម្រាប់លុបទេ' });
        }
        res.json({ success: true, message: 'បានលុបទិន្នន័យដោយជោគជ័យ' });
    } catch (err) {
        console.error('Error deleting container yard location:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការលុបទិន្នន័យ' });
    }
});

// ==========================================
// API Routes: Container Repair Logs
// ==========================================
app.get('/api/fleet/container-repairs', async (req, res) => {
    const { status, container_number } = req.query;
    try {
        let query = 'SELECT * FROM container_repair_logs WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (status) {
            query += ` AND status = $${paramIndex}`;
            params.push(status);
            paramIndex += 1;
        }

        if (container_number) {
            query += ` AND container_number ILIKE $${paramIndex}`;
            params.push(`%${container_number}%`);
            paramIndex += 1;
        }
        
        query += ' ORDER BY repair_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យការជួសជុលកុងតឺន័របានទេ' });
    }
});

app.post('/api/fleet/container-repairs', async (req, res) => {
    const { 
        container_number, container_size, container_type, shipping_line, 
        repair_date, block_code, row_number, tier_number, 
        repair_type, cost, technician_name, status, notes 
    } = req.body;
    
    const repairStatus = status || 'In Progress';
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const yardCheck = await client.query(
            `SELECT status FROM container_yard_locations WHERE container_number = $1`, 
            [container_number]
        );

        if (yardCheck.rows.length > 0) {
            const currentYardStatus = yardCheck.rows[0].status;
            if (currentYardStatus === 'Gate-Out' || currentYardStatus === 'In Repair') {
                await client.query('ROLLBACK');
                return res.status(400).json({ 
                    success: false, 
                    error: `កំហុស៖ កុងតឺន័រលេខ ${container_number} ស្ថិតក្នុងស្ថានភាព "${currentYardStatus}" រួចហើយ មិនអាចយកមកជួសជុលបានទេ!` 
                });
            }
        }

        const query = `
            INSERT INTO container_repair_logs 
            (container_number, container_size, container_type, shipping_line, repair_date, block_code, row_number, tier_number, repair_type, cost, technician_name, status, notes) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13) RETURNING *;
        `;
        const result = await client.query(query, [
            container_number, 
            container_size || "40'", 
            container_type || "DC", 
            shipping_line || null, 
            repair_date, 
            block_code || null, 
            parseInt(row_number) || 1, 
            parseInt(tier_number) || 1, 
            repair_type, 
            parseFloat(cost) || 0, 
            technician_name, 
            repairStatus, 
            notes
        ]);

        const yardStatus = repairStatus === 'Completed' ? 'Stored' : 'In Repair';
        await client.query(`
            UPDATE container_yard_locations 
            SET status = $1, updated_date = CURRENT_TIMESTAMP 
            WHERE container_number = $2
        `, [yardStatus, container_number]);

        await client.query('COMMIT');
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error saving container repair and updating yard:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកត់ត្រាការជួសជុល និងធ្វើបច្ចុប្បន្នភាពស្តុក' });
    } finally {
        client.release();
    }
});

app.put('/api/fleet/container-repairs/:id', async (req, res) => {
    const { id } = req.params;
    const { 
        container_number, container_size, container_type, shipping_line, 
        repair_date, block_code, row_number, tier_number, 
        repair_type, cost, technician_name, status, notes 
    } = req.body;

    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const query = `
            UPDATE container_repair_logs 
            SET container_number = $1, container_size = $2, container_type = $3, shipping_line = $4, 
                repair_date = $5, block_code = $6, row_number = $7, tier_number = $8, 
                repair_type = $9, cost = $10, technician_name = $11, status = $12, notes = $13
            WHERE id = $14 
            RETURNING *;
        `;
        const values = [
            container_number, container_size, container_type, shipping_line, 
            repair_date, block_code || null, parseInt(row_number) || 1, parseInt(tier_number) || 1, 
            repair_type, parseFloat(cost) || 0, technician_name, status, notes, id
        ];
        const result = await client.query(query, values);
        
        if (result.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        const yardStatus = status === 'Completed' ? 'Stored' : 'In Repair';
        await client.query(`
            UPDATE container_yard_locations 
            SET status = $1, updated_date = CURRENT_TIMESTAMP 
            WHERE container_number = $2
        `, [yardStatus, container_number]);

        await client.query('COMMIT');
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Error updating container repair:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែទិន្នន័យ' });
    } finally {
        client.release();
    }
});

// ==========================================
// API Routes: Container Gate-Out
// ==========================================
app.get('/api/fleet/container-gate-out', async (req, res) => {
    const { from, to, container_number } = req.query;
    try {
        let query = 'SELECT * FROM container_gate_out WHERE 1=1';
        let params = [];
        let paramIndex = 1;
        
        if (from && to) {
            query += ` AND gate_out_date::date BETWEEN $${paramIndex} AND $${paramIndex + 1}`;
            params.push(from, to);
            paramIndex += 2;
        }

        if (container_number) {
            query += ` AND container_number ILIKE $${paramIndex}`;
            params.push(`%${container_number}%`);
            paramIndex += 1;
        }
        
        query += ' ORDER BY gate_out_date DESC, id DESC';
        const result = await pool.query(query, params);
        res.json(result.rows);
    } catch (err) {
        res.status(500).json({ error: 'មិនអាចទាញយកទិន្នន័យការចេញកុងតឺន័របានទេ' });
    }
});

app.post('/api/fleet/container-gate-out', async (req, res) => {
    const { 
        container_number, container_size, container_type, shipping_line, 
        gate_out_date, truck_plate_number, driver_name, destination, bill_of_lading, released_by, notes 
    } = req.body;
    
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        const yardCheck = await client.query(
            `SELECT status FROM container_yard_locations WHERE container_number = $1`, 
            [container_number]
        );

        if (yardCheck.rows.length > 0) {
            const currentYardStatus = yardCheck.rows[0].status;
            if (currentYardStatus === 'Gate-Out' || currentYardStatus === 'In Repair') {
                await client.query('ROLLBACK');
                return res.status(400).json({ 
                    success: false, 
                    error: `កំហុស៖ កុងតឺន័រលេខ ${container_number} ស្ថិតក្នុងស្ថានភាព "${currentYardStatus}" រួចហើយ មិនអាចធ្វើការ Gate-Out ได้ទេ!` 
                });
            }
        }

        const query = `
            INSERT INTO container_gate_out 
            (container_number, container_size, container_type, shipping_line, gate_out_date, truck_plate_number, driver_name, destination, bill_of_lading, released_by, notes) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *;
        `;
        const result = await client.query(query, [
            container_number, 
            container_size || "40'", 
            container_type || "DC", 
            shipping_line || null, 
            gate_out_date || new Date(), 
            truck_plate_number, 
            driver_name, 
            destination, 
            bill_of_lading, 
            released_by, 
            notes
        ]);

        await client.query(`
            UPDATE container_yard_locations 
            SET status = 'Gate-Out', updated_date = CURRENT_TIMESTAMP 
            WHERE container_number = $1
        `, [container_number]);

        await client.query('COMMIT');
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error(err);
        res.status(500).json({ error: 'កំហុសក្នុងការកត់ត្រាការចេញកុងតឺន័រ (Gate-Out)' });
    } finally {
        client.release();
    }
});

app.put('/api/fleet/container-gate-out/:id', async (req, res) => {
    const { id } = req.params;
    const { 
        container_number, container_size, container_type, shipping_line, 
        gate_out_date, truck_plate_number, driver_name, destination, bill_of_lading, released_by, notes 
    } = req.body;
    try {
        const query = `
            UPDATE container_gate_out 
            SET container_number = $1, container_size = $2, container_type = $3, shipping_line = $4, 
                gate_out_date = $5, truck_plate_number = $6, driver_name = $7, destination = $8, 
                bill_of_lading = $9, released_by = $10, notes = $11
            WHERE id = $12 
            RETURNING *;
        `;
        const values = [
            container_number, container_size, container_type, shipping_line, 
            gate_out_date, truck_plate_number, driver_name, destination, 
            bill_of_lading, released_by, notes, id
        ];
        const result = await pool.query(query, values);
        
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យការចេញកុងតឺន័រនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating container gate-out:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការកែប្រែ/ដោះដូរទិន្នន័យ' });
    }
});
// 🌟 API សម្រាប់លុបទិន្នន័យ Gate-Out តាម ID
app.delete('/api/fleet/container-gate-out/:id', async (req, res) => {
    const { id } = req.params;
    const client = await pool.connect();
    try {
        await client.query('BEGIN');

        // (ជាជម្រើស) បើអ្នកចង់ឱ្យពេលលុប Gate-Out រួច ឱ្យវាដូរស្ថានភាពកុងតឺន័រក្នុង Yard មកជា Stored វិញ អ្នកអាចបើកកូដខាងក្រោមនេះ៖
        /*
        const gateOutRecord = await client.query('SELECT container_number FROM container_gate_out WHERE id = $1', [id]);
        if (gateOutRecord.rows.length > 0) {
            const containerNo = gateOutRecord.rows[0].container_number;
            await client.query(
                `UPDATE container_yard_locations SET status = 'Stored', updated_date = CURRENT_TIMESTAMP WHERE container_number = $1`,
                [containerNo]
            );
        }
        */

        // លុបទិន្នន័យចេញពីតារាង container_gate_out
        const deleteResult = await client.query('DELETE FROM container_gate_out WHERE id = $1 RETURNING *', [id]);

        if (deleteResult.rows.length === 0) {
            await client.query('ROLLBACK');
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យសម្រាប់លុបទេ' });
        }

        await client.query('COMMIT');
        res.json({ success: true, message: 'បានលុបទិន្នន័យដោយជោគជ័យ' });
    } catch (err) {
        await client.query('ROLLBACK');
        console.error('Delete Gate-Out Error:', err);
        res.status(500).json({ success: false, error: 'កំហុសក្នុងការលុបទិន្នន័យពី Server' });
    } finally {
        client.release();
    }
});

// ==========================================
// API Routes: Yard Operations
// ==========================================
app.get('/api/fleet/yard-operations', async (req, res) => {
    try {
        const query = 'SELECT * FROM yard_operations ORDER BY operation_date DESC';
        const result = await pool.query(query);
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching yard operations:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

app.post('/api/fleet/yard-operations', async (req, res) => {
    try {
        const { 
            container_number, operation_type, yard_location, 
            operation_date, equipment_used, operator_name, status, notes 
        } = req.body;

        if (!container_number || !operation_type || !yard_location || !operation_date || !operator_name || !status) {
            return res.status(400).json({ success: false, error: 'សូមបំពេញព័ត៌មានដែលចាំបាច់ឱ្យបានគ្រប់គ្រាន់!' });
        }

        const query = `
            INSERT INTO yard_operations 
            (container_number, operation_type, yard_location, operation_date, equipment_used, operator_name, status, notes) 
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8) 
            RETURNING *;
        `;
        const values = [
            container_number, operation_type, yard_location, 
            operation_date, equipment_used || null, operator_name, status, notes || null
        ];

        const result = await pool.query(query, values);
        res.status(201).json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving yard operation:', err);
        res.status(500).json({ success: false, error: 'មិនអាចរក្សាទុកទិន្នន័យក្នុង Database បានទេ' });
    }
});

app.put('/api/fleet/yard-operations/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const { 
            container_number, operation_type, yard_location, 
            operation_date, equipment_used, operator_name, status, notes 
        } = req.body;

        const query = `
            UPDATE yard_operations 
            SET container_number = $1, operation_type = $2, yard_location = $3, 
                operation_date = $4, equipment_used = $5, operator_name = $6, status = $7, notes = $8
            WHERE id = $9 
            RETURNING *;
        `;
        const values = [
            container_number, operation_type, yard_location, 
            operation_date, equipment_used || null, operator_name, status, notes || null, id
        ];

        const result = await pool.query(query, values);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating yard operation:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

app.delete('/api/fleet/yard-operations/:id', async (req, res) => {
    const { id } = req.params;
    try {
        const result = await pool.query('DELETE FROM yard_operations WHERE id = $1 RETURNING *;', [id]);
        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យនេះទេ' });
        }
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting yard operation:', err);
        res.status(500).json({ success: false, error: 'Database error' });
    }
});

// ==========================================
// API Routes: Security Logs
// ==========================================
app.get('/api/fleet/security-logs', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM security_logs ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching security logs:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.post('/api/fleet/security-logs', async (req, res) => {
    const { guard_name, shift_time, post_location, log_date, event_type, status, notes } = req.body;
    try {
        const query = `
            INSERT INTO security_logs (guard_name, shift_time, post_location, log_date, event_type, status, notes)
            VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *;
        `;
        const values = [guard_name, shift_time, post_location, log_date, event_type, status, notes];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving security log:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.put('/api/fleet/security-logs/:id', async (req, res) => {
    const { id } = req.params;
    const { guard_name, shift_time, post_location, log_date, event_type, status, notes } = req.body;
    try {
        const query = `
            UPDATE security_logs 
            SET guard_name = $1, shift_time = $2, post_location = $3, log_date = $4, event_type = $5, status = $6, notes = $7
            WHERE id = $8 
            RETURNING *;
        `;
        const values = [guard_name, shift_time, post_location, log_date, event_type, status, notes, id];
        const result = await pool.query(query, values);

        if (result.rows.length === 0) {
            return res.status(404).json({ success: false, error: 'រកមិនឃើញទិន្នន័យសន្តិសុខនេះទេ' });
        }

        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error updating security log:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

app.delete('/api/fleet/security-logs/:id', async (req, res) => {
    const { id } = req.params;
    try {
        await pool.query('DELETE FROM security_logs WHERE id = $1', [id]);
        res.json({ success: true, message: 'Deleted successfully' });
    } catch (err) {
        console.error('Error deleting security log:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ==========================================
// API Routes: WMS / OMS
// ==========================================
app.get('/api/wms-oms', async (req, res) => {
    try {
        const result = await pool.query('SELECT * FROM wms_oms_records ORDER BY id DESC');
        res.json(result.rows);
    } catch (err) {
        console.error('Error fetching WMS/OMS records:', err);
        res.status(500).json({ error: 'Server.js error' });
    }
});

app.post('/api/wms-oms', async (req, res) => {
    const { item_code, item_name, system_type, quantity, location_status } = req.body;
    try {
        const query = `
            INSERT INTO wms_oms_records (item_code, item_name, system_type, quantity, location_status)
            VALUES ($1, $2, $3, $4, $5) RETURNING *;
        `;
        const values = [item_code, item_name, system_type, parseInt(quantity) || 0, location_status];
        const result = await pool.query(query, values);
        res.json({ success: true, data: result.rows[0] });
    } catch (err) {
        console.error('Error saving WMS/OMS record:', err);
        res.status(500).json({ error: 'Server error' });
    }
});

// ចាប់ផ្តើមដំណើរការ Server
initializeDatabase().then(() => {
    app.listen(PORT, () => {
        console.log(`Server is running on http://localhost:${PORT}`);
    });
});
